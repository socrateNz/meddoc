import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { appendSecurityHeaders } from '@/middlewares/securityHeaders';
import { canAccessSection, decodePermissions } from '@/lib/permissions-catalog';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Variable d'environnement manquante : ${name}. Voir .env.example.`);
  }
  return value;
}

const JWT_SECRET = new TextEncoder().encode(requireEnv('JWT_SECRET'));
const REFRESH_SECRET = new TextEncoder().encode(requireEnv('JWT_REFRESH_SECRET'));

// Routes publiques qui ne nécessitent pas d'authentification
const publicPaths = ['/', '/api/auth/login', '/login', '/forgot-password', '/api/health'];

// Comptes usagers (patient, proche) : accueil sur /dashboard, jamais sur l'espace clinique.
const PORTAL_ROLES = ['PATIENT', 'FAMILY'];

// Accès par section de dashboard (indépendant du préfixe /dashboard/clinics/<id>/...) : chaque
// section exige une permission (src/lib/permissions-catalog.ts, SECTION_PERMISSIONS), partagée avec
// la barre latérale. Le jeton porte les permissions effectives du membre (rôle ajusté par sa
// clinique, rôles additionnels — cf. sessionPayload dans src/lib/auth.ts).

// Page d'arrivée des rôles qui n'ont pas de tableau de bord clinique (le médecin a le sien).
const ROLE_HOME_SECTION: Record<string, string> = { COMPTABLE: 'comptabilite', ACCUEIL: 'accueil', LABORANTIN: 'lab', MEDECIN: 'medecin' };

function withSecurityHeaders(response: NextResponse): NextResponse {
  appendSecurityHeaders(response.headers);
  return response;
}

// Action serveur (POST avec l'en-tête « next-action ») : le client attend une réponse d'action, pas
// une page HTML. Une redirection vers /login y produit « An unexpected response was received from
// the server » ; un 401 en texte clair donne une erreur lisible.
function isServerActionRequest(request: NextRequest): boolean {
  return request.method === 'POST' && request.headers.has('next-action');
}

function sessionExpiredForServerAction(): NextResponse {
  return withSecurityHeaders(new NextResponse('Session expirée, reconnectez-vous.', {
    status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' },
  }));
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Si c'est un fichier statique ou une image, on ignore
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/favicon.ico') ||
    pathname.includes('.')
  ) {
    return NextResponse.next();
  }

  // Page d'accueil publique : seule page où le pixel Facebook est autorisé (cf. facebook-pixel.tsx).
  if (pathname === '/') {
    const response = NextResponse.next();
    appendSecurityHeaders(response.headers, { marketing: true });
    return response;
  }

  // Si c'est une route publique
  if (publicPaths.includes(pathname) || pathname.startsWith('/reset-password')) {
    return withSecurityHeaders(NextResponse.next());
  }

  // Routes appelées par des services externes (cron) avec leur propre secret
  // partagé plutôt qu'un cookie de session — voir CRON_SECRET dans .env.example.
  if (pathname.startsWith('/api/cron/')) {
    return withSecurityHeaders(NextResponse.next());
  }

  // Interopérabilité (FHIR, HL7) : systèmes externes authentifiés par clé d'API dans la route
  // elle-même (cf. src/lib/integration-auth.ts), jamais par cookie de session.
  if (pathname.startsWith('/api/fhir/') || pathname.startsWith('/api/hl7/')) {
    return withSecurityHeaders(NextResponse.next());
  }

  let token = request.cookies.get('token')?.value;
  const refreshToken = request.cookies.get('refreshToken')?.value;
  let newAccessToken: string | null = null;

  // Le cookie `token` vit 15 min à partir de sa RÉCEPTION par le navigateur, alors que le JWT qu'il
  // contient expire 15 min après sa SIGNATURE sur le serveur. Avec la latence du réseau (mobile
  // surtout), le cookie survit donc un court instant à son JWT, et le navigateur envoie un jeton
  // déjà expiré. Un jeton présent mais refusé est traité comme absent : le bloc suivant le renouvelle
  // avec le refreshToken, au lieu de répondre 401 (ou /login) à une session encore valable.
  let accessPayload: JWTPayload | null = null;
  if (token) {
    try {
      accessPayload = (await jwtVerify(token, JWT_SECRET)).payload;
    } catch {
      token = undefined;
    }
  }

  // Refresh token rotation in middleware if access token has expired
  if (!token && refreshToken) {
    try {
      const { payload: refreshPayload } = await jwtVerify(refreshToken, REFRESH_SECRET);
      if (refreshPayload && refreshPayload.userId) {
        newAccessToken = await new SignJWT({
          userId: refreshPayload.userId,
          email: refreshPayload.email,
          role: refreshPayload.role,
          organizationId: refreshPayload.organizationId,
          organizationType: refreshPayload.organizationType,
          pb: refreshPayload.pb,
          hc: refreshPayload.hc,
        })
          .setProtectedHeader({ alg: 'HS256' })
          .setExpirationTime('15m')
          .sign(JWT_SECRET);
        
        token = newAccessToken;
        // Le nouveau jeton doit aussi être visible de la page rendue dans CETTE requête, pas
        // seulement posé sur la réponse : getCurrentUser() (src/lib/auth.ts) lit le cookie de la
        // requête. Sans cela il reçoit null, et clinics/[id]/layout.tsx appelle redirect("/login")
        // en plein streaming, d'où l'erreur React #310 (« Rendered more hooks… »). RequestCookies
        // met à jour l'en-tête cookie de la requête, recopié plus bas dans requestHeaders.
        request.cookies.set('token', newAccessToken);
      }
    } catch (e) {
      // Refresh token is expired or invalid
    }
  }

  // Si pas de token et qu'on essaie d'accéder au dashboard -> redirection vers login
  if (!token && !pathname.startsWith('/api')) {
    if (isServerActionRequest(request)) return sessionExpiredForServerAction();
    return withSecurityHeaders(NextResponse.redirect(new URL('/login', request.url)));
  }

  // Si pas de token et qu'on essaie d'accéder à une API protégée -> erreur 401
  if (!token && pathname.startsWith('/api')) {
    return withSecurityHeaders(NextResponse.json({ error: 'Non autorisé' }, { status: 401 }));
  }

  try {
    // Jeton déjà vérifié plus haut, sauf s'il vient d'être renouvelé.
    const payload = accessPayload ?? (await jwtVerify(token!, JWT_SECRET)).payload;
    const role = payload.role as string;
    // Permissions effectives portées par le jeton ; jeton émis avant leur ajout : permissions par
    // défaut du rôle.
    const subject = typeof payload.pb === 'string' ? { role, permissions: decodePermissions(payload.pb) } : role;

    // Accueil d'un utilisateur de clinique : sa clinique. Redirigé ICI, avant tout rendu, plutôt
    // que par le redirect() de src/app/dashboard/page.tsx : /dashboard a un loading.tsx, la page
    // est donc déjà en streaming (200) quand ce redirect() arrive, et Next doit alors recharger
    // toute la page côté navigateur — rechargement qui déclenche l'erreur React #310 (« Rendered
    // more hooks… ») dans le routeur de Next, visible quelques secondes à chaque connexion.
    // Patients et familles en sont exclus : l'espace clinique est réservé au personnel (cf.
    // clinics/[id]/layout.tsx, qui les renvoie vers /dashboard) — les y envoyer d'ici faisait
    // boucler les deux redirections à l'infini.
    // Établissement indépendant (HOLDING dont la couche holding est masquée) : même accueil, même
    // raison. Son jeton porte l'id de sa clinique (`hc`, cf. standaloneHomeClinicId dans
    // src/lib/auth.ts), car le middleware n'a pas accès à la base. Holding classique : pas de `hc`.
    const homeClinicId =
      payload.organizationType === 'CLINIC'
        ? payload.organizationId
        : payload.organizationType === 'HOLDING' && typeof payload.hc === 'string'
          ? payload.hc
          : null;
    const clinicHome =
      homeClinicId && !PORTAL_ROLES.includes(role) ? `/dashboard/clinics/${homeClinicId as string}` : null;
    // Comptable, accueil, laborantin, médecin : arrivée sur leur page — si leur rôle (ajusté par la
    // clinique) y donne toujours accès ; sinon le tableau de bord clinique, qui ne leur montre alors
    // qu'un message (cf. clinics/[id]/page.tsx). Jamais de boucle : `home` est toujours ouvert.
    const preferredSection = ROLE_HOME_SECTION[role];
    const homeSection = preferredSection && canAccessSection(subject, preferredSection) ? preferredSection : null;
    const home = clinicHome ? (homeSection ? `${clinicHome}/${homeSection}` : clinicHome) : '/dashboard';
    const redirectTo = (path: string) => {
      const res = NextResponse.redirect(new URL(path, request.url));
      if (newAccessToken) {
        res.cookies.set({
          name: 'token',
          value: newAccessToken,
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge: 60 * 15,
          path: '/',
        });
      }
      return withSecurityHeaders(res);
    };
    if (pathname === '/dashboard' && home !== '/dashboard') {
      return redirectTo(home);
    }
    // Le tableau de bord clinique (statistiques médicales et financières) n'est pas pour eux.
    if (clinicHome && homeSection && pathname === clinicHome) {
      return redirectTo(home);
    }

    // RBAC: Filtrage des pages en fonction du rôle, quel que soit le préfixe
    // (/dashboard/<section> pour une holding, /dashboard/clinics/<id>/<section> pour une clinique)
    const sectionMatch = pathname.match(/^\/dashboard\/(?:clinics\/[^/]+\/)?([^/]+)/);
    const section = sectionMatch?.[1];
    if (section && !canAccessSection(subject, section)) {
      return redirectTo(home);
    }

    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-user-id', payload.userId as string);
    requestHeaders.set('x-user-role', role);
    if (payload.organizationId) {
      requestHeaders.set('x-organization-id', payload.organizationId as string);
    }
    if (payload.organizationType) {
      requestHeaders.set('x-organization-type', payload.organizationType as string);
    }

    const response = NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });

    // Set new cookie if regenerated
    if (newAccessToken) {
      response.cookies.set({
        name: 'token',
        value: newAccessToken,
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 60 * 15,
        path: '/',
      });
    }

    return withSecurityHeaders(response);
  } catch (error) {
    if (pathname.startsWith('/api')) {
      return withSecurityHeaders(NextResponse.json({ error: 'Token invalide' }, { status: 401 }));
    }
    if (isServerActionRequest(request)) return sessionExpiredForServerAction();
    return withSecurityHeaders(NextResponse.redirect(new URL('/login', request.url)));
  }
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};

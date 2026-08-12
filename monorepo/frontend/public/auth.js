/* RemiliaNET sign-in — OIDC Authorization Code with PKCE.

   Public client: there is no secret, because there is nowhere in a static
   page to keep one. PKCE is what replaces it — a random verifier stays in
   this tab while only its SHA-256 hash travels to the authorize endpoint, so
   an intercepted authorization code is useless without the tab that started
   the flow.

   Loaded before app.js, which calls Auth.init() once at startup.

   Nothing here is trusted by the backend. The page can present a token; only
   the backend decides who that token belongs to, by checking its signature
   against the realm's public keys. Everything below is presentation. */

(() => {
  const CFG = window.CONFIG || {};
  const CLIENT_ID = CFG.remiliaClientId || "";
  const API = CFG.apiUrl || "";

  /* Not deployment-specific, so these stay constants rather than more Railway
     variables to keep in sync. The OIDC paths come from the realm's discovery
     document. */
  const ORIGIN = "https://www.remilia.net";
  const ISSUER = `${ORIGIN}/oidc/realms/remilia`;
  const AUTHORIZE_URL = `${ISSUER}/protocol/openid-connect/auth`;
  const TOKEN_URL = `${ISSUER}/protocol/openid-connect/token`;

  /* Just `openid`. The client's remilia: scopes are attached at the
     authorization server from what the application was registered with, so
     listing them here would be noise at best and a rejected request at
     worst. */
  const SCOPE = "openid";

  /* Always the origin the flow started on, never a hardcoded domain. The site
     answers on two live origins (the custom domain and the Railway one) and
     the PKCE verifier lives in sessionStorage, which is per-origin — a flow
     that began on one origin and came back on the other would find no
     verifier and fail. Registered verbatim for every origin, including both
     localhost ports. */
  const redirectUri = () => `${location.origin}/`;

  const VERIFIER_KEY = "remiliaPkceVerifier";
  const STATE_KEY = "remiliaOauthState";
  const TOKENS_KEY = "remiliaTokens";

  /* Refresh this long before the access token actually expires, so a request
     is never sent with a token that dies in flight. */
  const REFRESH_MARGIN_MS = 60_000;

  const listeners = new Set();

  const Auth = {
    enabled: Boolean(CLIENT_ID),
    account: null, // { sub, handle } once signed in
    error: null,   // last sign-in failure, for the UI to show
  };

  function emit() {
    for (const fn of listeners) fn(Auth);
  }

  /* ---- storage ---------------------------------------------------------
     Tokens go in localStorage so a session survives closing the tab, which
     matches how the admin token is already kept. The trade is the usual one
     for a static frontend: anything that can run script on this origin can
     read them. Acceptable here because the blast radius is a screenshot map,
     and the alternative — a server-side session — means giving a site that
     currently has no sessions at all one to maintain. */

  function readTokens() {
    try {
      return JSON.parse(localStorage.getItem(TOKENS_KEY) || "null");
    } catch {
      return null;
    }
  }

  function writeTokens(tokens) {
    if (!tokens) localStorage.removeItem(TOKENS_KEY);
    else localStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  }

  // The response gives a lifetime in seconds; an absolute deadline is what's
  // actually useful after a reload an hour later.
  function storeTokenResponse(data) {
    writeTokens({
      access_token: data.access_token,
      // Rotation is possible, so the newest refresh token always replaces the
      // old one — but a response that omits it must not wipe what we have.
      refresh_token: data.refresh_token || readTokens()?.refresh_token || null,
      id_token: data.id_token || null,
      expires_at: Date.now() + (Number(data.expires_in) || 0) * 1000,
    });
  }

  /* ---- PKCE ------------------------------------------------------------ */

  function base64url(bytes) {
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  const randomValue = (n) => base64url(crypto.getRandomValues(new Uint8Array(n)));

  async function challengeFor(verifier) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier)
    );
    return base64url(new Uint8Array(digest));
  }

  /* ---- sign in --------------------------------------------------------- */

  async function signIn() {
    if (!Auth.enabled) return;
    const state = randomValue(16);
    const verifier = randomValue(32);

    // Persisted before the redirect, or there is nothing to come back to.
    sessionStorage.setItem(STATE_KEY, state);
    sessionStorage.setItem(VERIFIER_KEY, verifier);

    const params = new URLSearchParams({
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: redirectUri(),
      scope: SCOPE,
      state,
      code_challenge: await challengeFor(verifier),
      code_challenge_method: "S256",
    });
    location.assign(`${AUTHORIZE_URL}?${params}`);
  }

  /* Local sign-out only: it forgets this site's tokens and deliberately does
     not visit the realm's end-session endpoint. Signing out of a map should
     not sign you out of RemiliaNET everywhere else, and a global logout would
     need its own separately-registered post-logout URI to come back to. */
  function signOut() {
    writeTokens(null);
    Auth.account = null;
    Auth.error = null;
    emit();
  }

  /* ---- callback -------------------------------------------------------- */

  async function exchange(body) {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error_description || data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function completeCallback() {
    const params = new URLSearchParams(location.search);
    const code = params.get("code");
    const error = params.get("error");
    if (!code && !error) return;

    /* Strip the query immediately, before anything can await. An
       authorization code is single-use, so one left in the address bar turns
       an ordinary refresh into an invalid_grant. */
    history.replaceState({}, "", location.pathname);

    const expected = sessionStorage.getItem(STATE_KEY);
    const verifier = sessionStorage.getItem(VERIFIER_KEY);
    sessionStorage.removeItem(STATE_KEY);
    sessionStorage.removeItem(VERIFIER_KEY);

    if (error) {
      Auth.error = params.get("error_description") || error;
      return;
    }
    // A reply whose state doesn't match the one this tab sent didn't come
    // from a flow this tab started, so the code is not ours to redeem.
    if (!expected || params.get("state") !== expected) {
      Auth.error = "Sign-in could not be verified. Please try again.";
      return;
    }
    if (!verifier) {
      Auth.error = "Sign-in expired. Please try again.";
      return;
    }

    try {
      storeTokenResponse(await exchange({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(),
        code_verifier: verifier,
      }));
    } catch (err) {
      Auth.error = `Could not complete sign-in: ${err.message}`;
    }
  }

  /* ---- tokens ---------------------------------------------------------- */

  // One refresh at a time. Several callers can want a token in the same tick
  // (the profile lookup and an upload, say) and each firing its own refresh
  // would race — with rotation on, the loser's token is already dead.
  let refreshing = null;

  async function refresh(tokens) {
    if (!tokens?.refresh_token) return null;
    refreshing ??= exchange({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    })
      .then((data) => {
        storeTokenResponse(data);
        return readTokens();
      })
      .catch(() => {
        // invalid_grant here means expired or revoked, and there is no way
        // back without another visit to the authorization endpoint.
        writeTokens(null);
        return null;
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }

  async function token() {
    let tokens = readTokens();
    if (!tokens?.access_token) return null;
    if (Date.now() > tokens.expires_at - REFRESH_MARGIN_MS) {
      tokens = await refresh(tokens);
    }
    return tokens?.access_token ?? null;
  }

  /* Identity comes from our own backend, not from RemiliaNET directly. The
     /api/v1 service documents no cross-origin policy, so a call from the page
     may simply be blocked — and the backend has to verify the signature
     anyway before it will attach an account to an upload, so this asks the
     one party whose answer actually counts. */
  async function loadAccount() {
    const accessToken = await token();
    if (!accessToken) return null;
    try {
      const res = await fetch(`${API}/auth/me`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.status === 401) {
        // The backend rejected a token we thought was fine — treat it as
        // signed out rather than leaving a stale name on screen.
        writeTokens(null);
        return null;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch (err) {
      // The map itself doesn't need an account to work, so a backend that
      // can't be reached just leaves the header signed out.
      console.error("Could not load RemiliaNET account:", err);
      return null;
    }
  }

  async function init() {
    if (!Auth.enabled) return Auth;
    await completeCallback();
    Auth.account = await loadAccount();
    emit();
    return Auth;
  }

  Object.assign(Auth, {
    init,
    signIn,
    signOut,
    token,
    onChange: (fn) => listeners.add(fn),
    /* Profile pages live at remilia.net/~handle. Only ever called with a
       handle the row actually carries: the Minecraft name on a screenshot is
       a different namespace, and pointing it here would credit whoever
       happens to hold the matching RemiliaNET account. */
    profileUrl: (handle) => `${ORIGIN}/~${encodeURIComponent(handle)}`,

    /* Public and CORS-open (`access-control-allow-origin: *`), so the page
       reads profiles for itself. That's the opposite of /auth/me, which has
       to go through our backend — but for a different reason: this is
       display, and nothing here is trusted to say who *you* are. */
    profileApiUrl: (handle) => `${ORIGIN}/api/v1/users/${encodeURIComponent(handle)}`,

    /* A profile's own `pfpUrl` comes back as a site-relative path while the
       ones nested under friends are absolute, so both have to work. */
    imageUrl: (path) =>
      /^https?:\/\//.test(path || "") ? path : `${ORIGIN}${path || ""}`,
  });

  window.Auth = Auth;
})();

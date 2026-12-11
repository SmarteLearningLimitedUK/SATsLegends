// This script exists only in the disposable simulator application. The
// production account URL is replaced with a reserved .invalid host there.
(() => {
  const scenario = navigator.userAgent.match(/LexcoriaNativeQA\/([a-z-]+)/)?.[1];
  const api = 'https://lexcoria-simulator.invalid';
  const child = { id: '79028fbd-f451-4894-8bc8-46672cd3e7c2', nickname: 'Fresh learner' };
  const authKey = 'sb-lexcoria-simulator-auth-token';
  const pendingKey = 'legends-outbox:' + child.id + ':english';
  const realFetch = window.fetch.bind(window);
  const json = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json' },
  });
  window.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== api) {
      if (url.origin !== location.origin && ['http:', 'https:'].includes(url.protocol)) {
        throw new Error('External network disabled in the simulator account fixture');
      }
      return realFetch(input, options);
    }
    if (url.pathname === '/rest/v1/rpc/has_game_access') return json(true);
    if (url.pathname === '/rest/v1/child_profiles') return json([child]);
    if (url.pathname === '/rest/v1/child_progress') {
      // On relaunch the server has no record. XP and the changed hero can
      // only be recovered by the application's own unsynced-save path.
      return json(scenario === 'build-save' ? {
        revision: 0, last_request_id: null, progression: {},
        player: { playerName: 'Keeper', avatarId: 'barratt', level: 4, xp: 137 },
      } : null);
    }
    if (url.pathname === '/rest/v1/rpc/save_child_progress') {
      return json({ message: 'Simulated offline save' }, 503);
    }
    return json({ message: 'Unexpected simulator account request' }, 404);
  };

  if (scenario === 'signed-out') {
    localStorage.removeItem(authKey);
    return;
  }
  if (!['rotate', 'build-save', 'restore-save'].includes(scenario)) return;
  if (scenario === 'build-save') localStorage.removeItem(pendingKey);
  const user = { id: 'fb547990-a14f-4fa1-8781-fb9224325d4b', aud: 'authenticated', role: 'authenticated' };
  sessionStorage.setItem('legends-child:' + user.id, child.id);
  const expiry = Math.floor(Date.now() / 1000) + 7200;
  const encode = value => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const token = [encode({ alg: 'none', typ: 'JWT' }), encode({ sub: user.id, role: user.role, exp: expiry }), 'fixture'].join('.');
  localStorage.setItem(authKey, JSON.stringify({
    access_token: token, refresh_token: 'offline-simulator-only', token_type: 'bearer',
    expires_in: 7200, expires_at: expiry, user,
  }));
  const path = { rotate: '/game/1/5', 'build-save': '/avatar', 'restore-save': '/profile' }[scenario];
  history.replaceState(null, '', path);
})();

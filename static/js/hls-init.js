
(function(){
  const videos = document.querySelectorAll('video[data-hls]');
  // Optional hard-coded master. Prefer video[data-hls-master] from
  // params.cameraMasterUrl. Empty here so config.toml stays the source.
  // If the master is missing, the player falls back to data-hls (index.m3u8).
  const HLS_MASTER_URL = '';
  const hlsInstances = new Map();
  const errorStart = new Map();
  const timers = new Map();
  // Reconnect backoff (2s, 4s, 8s ... capped at 60s), reset once the stream plays.
  const reconnectDelayMs = 2000;
  const reconnectMaxMs = 60000;
  const failCounts = new Map();
  function reconnectDelay(key){
    const n = failCounts.get(key) || 0;
    return Math.min(reconnectDelayMs * Math.pow(2, n), reconnectMaxMs);
  }
  const lang = (document.documentElement.getAttribute('lang') || 'ru').toLowerCase().startsWith('en') ? 'en' : 'ru';
  const messages = {
    ru: {
      connecting: 'Подключение…',
      connected: 'Подключено',
      buffering: 'Буферизация…',
      bufferingShort: 'Буферизация',
      matchingQuality: 'Подбираем качество под скорость вашего интернета…',
      streamUnavailable: 'Поток недоступен',
      unsupported: 'HLS не поддерживается в этом браузере',
      adblock: 'Отключите блокировщик рекламы для просмотра трансляции.',
      connectionError: seconds => `Ошибка подключения. Переподключение (${seconds}s)`
    },
    en: {
      connecting: 'Connecting…',
      connected: 'Connected',
      buffering: 'Buffering…',
      bufferingShort: 'Buffering',
      matchingQuality: 'Matching quality to your connection speed…',
      streamUnavailable: 'Stream unavailable',
      unsupported: 'HLS is not supported in this browser',
      adblock: 'Disable your ad blocker to view the stream.',
      connectionError: seconds => `Connection error. Reconnecting (${seconds}s)`
    }
  };

  function msg(key, value){
    const text = messages[lang][key] || messages.ru[key];
    return typeof text === 'function' ? text(value) : text;
  }

  function setStatus(status, text, state){
    if (!status) return;
    status.textContent = text;
    status.className = ('status ' + (state || '')).trim();
  }

  function videoKey(video){
    const url = video.getAttribute('data-hls') || '';
    const index = Array.prototype.indexOf.call(videos, video);
    return url + '|' + (video.id || index);
  }

  function updateCountdown(key){
    const start = errorStart.get(key) || Date.now();
    const elapsed = (Date.now() - start)/1000;
    return Math.max((reconnectDelay(key) / 1000) - elapsed, 0);
  }

  function clearTimer(key){
    const timer = timers.get(key);
    if (timer){
      clearInterval(timer);
      timers.delete(key);
    }
  }

  function destroyHls(key){
    const hls = hlsInstances.get(key);
    if (hls){
      try { hls.destroy(); } catch(e){}
      hlsInstances.delete(key);
    }
  }

  function cleanup(key){
    destroyHls(key);
    clearTimer(key);
    errorStart.delete(key);
  }

  function scheduleReconnect(key, video, status){
    if (video) disarmBuffer(video);
    if (!errorStart.has(key)) errorStart.set(key, Date.now());
    setStatus(status, msg('connectionError', Math.ceil(updateCountdown(key))), 'error reconnecting');
    if (timers.has(key)) return;

    timers.set(key, setInterval(() => {
      const seconds = Math.ceil(updateCountdown(key));
      setStatus(status, msg('connectionError', seconds), 'error reconnecting');
      if (seconds <= 0){
        clearTimer(key);
        errorStart.delete(key);
        failCounts.set(key, (failCounts.get(key) || 0) + 1);
        delete video.dataset.hlsUsingFallback;
        setup(video);
      }
    }, 1000));
  }

  function markConnected(key, pane, status){
    pane && pane.classList.add('loaded');
    const video = pane && pane.querySelector('video');
    // Keep the first-start overlay until a real playing event; MANIFEST_PARSED
    // is earlier and is when hls.js is still probing bandwidth.
    if (video && video.dataset.streamStarted === '1') disarmBuffer(video);
    else if (video && video.dataset.buffering === '1') showMeter(video, Number(video.dataset.bufferPct || 0));
    setStatus(status, msg('connected'), 'connected');
    failCounts.delete(key);
    signFails = 0;
    clearTimer(key);
    errorStart.delete(key);
  }

  function bufferMeter(video){
    const pane = video.closest('.tab-pane');
    if (!pane) return null;
    let box = pane.querySelector('.buffer-meter');
    if (box) return box;
    box = document.createElement('div');
    box.className = 'buffer-meter';
    box.hidden = true;
    box.innerHTML = '<span class="buffer-meter__hint" hidden></span><span class="buffer-meter__pct">0%</span><span class="buffer-meter__bar"><span></span></span><span class="buffer-meter__label"></span>';
    pane.appendChild(box);
    return box;
  }

  function isPriming(video){
    return !video || video.dataset.streamStarted !== '1';
  }

  function showMeter(video, pct){
    const box = bufferMeter(video);
    if (!box) return;
    const next = Math.max(0, Math.min(99, Math.round(pct)));
    const priming = isPriming(video);
    const hint = box.querySelector('.buffer-meter__hint');
    const num = box.querySelector('.buffer-meter__pct');
    const bar = box.querySelector('.buffer-meter__bar span');
    const label = box.querySelector('.buffer-meter__label');
    box.classList.toggle('is-probing', priming);
    if (hint) {
      hint.hidden = !priming;
      hint.textContent = priming ? msg('matchingQuality') : '';
    }
    if (num) num.textContent = next + '%';
    if (bar) bar.style.width = next + '%';
    if (label) {
      label.textContent = priming ? '' : msg('bufferingShort');
      label.hidden = priming;
    }
    box.hidden = false;
    const pane = video.closest('.tab-pane');
    if (pane) pane.classList.add('is-buffering');
  }

  function noteBuffer(video, pct){
    if (video.dataset.buffering !== '1') return;
    const prev = Number(video.dataset.bufferPct || 0);
    const next = Math.max(prev, Math.max(0, Math.min(99, pct)));
    video.dataset.bufferPct = String(next);
    showMeter(video, next);
  }

  function armBuffer(video){
    const fresh = video.dataset.buffering !== '1';
    video.dataset.buffering = '1';
    if (fresh) video.dataset.bufferPct = '0';
    showMeter(video, Number(video.dataset.bufferPct || 0));
  }

  function disarmBuffer(video){
    video.dataset.buffering = '0';
    video.dataset.bufferPct = '0';
    const pane = video.closest('.tab-pane');
    if (pane) pane.classList.remove('is-buffering');
    const box = pane && pane.querySelector('.buffer-meter');
    if (box) box.hidden = true;
  }

  function bufferAhead(video){
    const t = video.currentTime || 0;
    const ranges = video.buffered;
    if (!ranges) return 0;
    for (let i = 0; i < ranges.length; i++){
      if (ranges.start(i) - 0.35 <= t && t <= ranges.end(i)) {
        return Math.max(0, ranges.end(i) - t);
      }
    }
    return 0;
  }

  function bindVideoEvents(video){
    if (video.dataset.hlsEventsBound) return;
    video.dataset.hlsEventsBound = 'true';

    video.addEventListener('error', () => {
      const key = videoKey(video);
      if (hlsInstances.has(key)) return;
      const fallback = video.getAttribute('data-hls') || '';
      if (configuredMaster(video) && fallback && video.dataset.hlsUsingFallback !== '1') {
        video.dataset.hlsUsingFallback = '1';
        setup(video);
        return;
      }
      const container = video.closest('.camera-container') || document;
      const status = container.querySelector('.status');
      scheduleReconnect(key, video, status);
    });

    video.addEventListener('waiting', () => {
      const key = videoKey(video);
      if (timers.has(key)) return;
      if (window.Hls && window.Hls.isSupported() && !hlsInstances.has(key)) return;
      const container = video.closest('.camera-container') || document;
      const status = container.querySelector('.status');
      setStatus(status, msg('buffering'), 'buffering');
      armBuffer(video);
      noteBuffer(video, bufferAhead(video) / 2 * 100);
    });

    video.addEventListener('progress', () => {
      if (video.dataset.buffering !== '1') return;
      noteBuffer(video, bufferAhead(video) / 2 * 100);
    });

    video.addEventListener('playing', () => {
      video.dataset.streamStarted = '1';
      const key = videoKey(video);
      const container = video.closest('.camera-container') || document;
      const status = container.querySelector('.status');
      const pane = video.closest('.tab-pane') || container;
      markConnected(key, pane, status);
    });
  }

  const camToken = { exp: 0, sig: '' };

  function dropToken(){
    camToken.exp = 0;
    camToken.sig = '';
  }

  function streamPath(url){
    try {
      return new URL(url, window.location.href).pathname.split('/').filter(Boolean)[0] || '';
    } catch (e) {
      return '';
    }
  }

  function isMobileClient(){
    try {
      if (window.matchMedia && window.matchMedia('(max-width: 800px), (pointer: coarse)').matches) {
        return true;
      }
    } catch (e) {}
    return /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  }

  function configuredMaster(video){
    const fromAttr = ((video && video.getAttribute('data-hls-master')) || '').trim();
    const fromConst = String(HLS_MASTER_URL || '').trim();
    return fromAttr || fromConst;
  }

  function playerSrc(video){
    if (video && video.dataset.hlsUsingFallback === '1') {
      return video.getAttribute('data-hls') || '';
    }
    return configuredMaster(video) || (video && video.getAttribute('data-hls')) || '';
  }

  function qualityName(height){
    const h = Number(height) || 0;
    if (h >= 1260) return '1440p';
    if (h >= 900) return '1080p';
    if (h >= 600) return '720p';
    if (h >= 400) return '480p';
    if (h > 0) return Math.round(h) + 'p';
    return '';
  }

  // bits/s for the first ABR pick. Do not use navigator.connection.downlink:
  // Chrome reports a coarse cap (often 10) on a phone as well as a desktop,
  // so every Chromium client started on 1440p. Real fragments move the
  // estimate after that. A 12e6 estimate clears the 1440p rung (~5.6).
  // 720p is only for data-saver and slow-2g/2g/3g; everyone else, including
  // phones on Wi-Fi or a normal LTE link, starts like a desktop.
  function preferLowStart(){
    try {
      const c = navigator.connection;
      if (c && c.saveData) return true;
      const t = c && c.effectiveType;
      if (t === 'slow-2g' || t === '2g' || t === '3g') return true;
    } catch (e) {}
    return false;
  }

  function defaultBandwidthEstimate(){
    // 12 Mbit/s clears the 1440p rung (~5.6, sometimes a bit higher) on the
    // first pick for any client that is not on data-saver or a slow link.
    // testBandwidth is off: with two rungs it ignores this estimate and starts
    // everyone at 720p until a speed test clears ~9.5 Mbit/s.
    if (!preferLowStart()) return 12e6;
    try {
      const c = navigator.connection;
      const t = c && c.effectiveType;
      if (t === 'slow-2g' || t === '2g') return 4e5;
      if (c && c.saveData) return 7e5;
      if (t === '3g') return 9e5;
    } catch (e) {}
    return 1.2e6;
  }

  function setQualityLabel(name){
    if (!name) return;
    const prefix = lang === 'en' ? 'Video, ' : 'Видео, ';
    document.querySelectorAll('[data-cam-quality]').forEach(function(el){
      el.textContent = prefix + name;
    });
  }

  function bindQualityFromVideo(video){
    if (!video || video.dataset.qualityBound) return;
    video.dataset.qualityBound = '1';
    const sync = function(){
      if (video.videoHeight) setQualityLabel(qualityName(video.videoHeight));
    };
    video.addEventListener('resize', sync);
    video.addEventListener('loadedmetadata', sync);
  }

  // Add or refresh exp/sig without a second '?', and without dropping
  // other query params (session= on MediaMTX variants, already-signed
  // relative URIs in the rewritten master). Do not rebase relative URLs
  // against the site origin — hls.js already resolves them vs the master.
  function withSig(url){
    if (!camToken.sig || !url) return url;
    const hashAt = url.indexOf('#');
    const hash = hashAt === -1 ? '' : url.slice(hashAt);
    const main = hashAt === -1 ? url : url.slice(0, hashAt);
    const qAt = main.indexOf('?');
    const base = qAt === -1 ? main : main.slice(0, qAt);
    const params = new URLSearchParams(qAt === -1 ? '' : main.slice(qAt + 1));
    params.set('exp', String(camToken.exp));
    params.set('sig', camToken.sig);
    const qs = params.toString();
    return base + (qs ? '?' + qs : '') + hash;
  }

  let signFlight = null;
  // Same backoff for the ticket/sign requests themselves (hls.js loader calls too).
  let signFails = 0;
  let signRetryAt = 0;

  async function ensureSiteTicket(){
    const res = await fetch('/cam-ticket', {
      credentials: 'include',
      cache: 'no-store'
    });
    return res.ok;
  }

  async function ensureToken(streamUrl){
    const path = streamPath(streamUrl);
    if (!path) return false;
    if (camToken.sig && camToken.exp * 1000 - Date.now() > 120000) return true;
    if (signFlight) return signFlight;
    if (Date.now() < signRetryAt) return false;
    signFlight = (async function(){
      // Network/adblock failures resolve to false (caller retries) instead of an
      // uncaught "TypeError: Failed to fetch" in the console.
      try {
      const ticket = await ensureSiteTicket();
      if (!ticket) return false;
      const endpoint = new URL(streamUrl, window.location.href);
      endpoint.pathname = '/sign/' + path;
      endpoint.search = '';
      const res = await fetch(endpoint.toString(), {
        credentials: 'include',
        mode: 'cors',
        cache: 'no-store'
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data || !data.sig || !data.exp) return false;
      camToken.exp = data.exp;
      camToken.sig = data.sig;
      return true;
      } catch (e) {
        return false;
      }
    })();
    try {
      const ok = await signFlight;
      if (ok) { signFails = 0; signRetryAt = 0; }
      else {
        signRetryAt = Date.now() + Math.min(reconnectDelayMs * Math.pow(2, signFails), reconnectMaxMs) - 250;
        signFails++;
      }
      return ok;
    } finally {
      signFlight = null;
    }
  }

  function signedLoader(){
    const Base = window.Hls && window.Hls.DefaultConfig && window.Hls.DefaultConfig.loader;
    if (!Base) return undefined;
    return class extends Base {
      load(context, config, callbacks){
        const run = () => {
          if (context && context.url) context.url = withSig(context.url);
          super.load(context, config, callbacks);
        };
        const left = camToken.exp * 1000 - Date.now();
        if (camToken.sig && left > 120000) {
          run();
          return;
        }
        const src = (context && context.url) || '';
        ensureToken(src).then(run).catch(run);
      }
    };
  }

  async function setup(video){
    const url = playerSrc(video);
    const fallbackUrl = video.getAttribute('data-hls') || '';
    const container = video.closest('.camera-container') || document;
    const status = container.querySelector('.status');
    const pane = video.closest('.tab-pane') || container;
    const key = videoKey(video);

    if (!url){
      setStatus(status, msg('streamUnavailable'), 'error');
      return;
    }

    cleanup(key);
    bindVideoEvents(video);
    bindQualityFromVideo(video);
    delete video.dataset.hlsMediaRetried;
    delete video.dataset.hlsNetRetried;
    delete video.dataset.streamStarted;
    setStatus(status, msg('connecting'), '');
    armBuffer(video);

    const signed = await ensureToken(url);
    if (!signed){
      const canFallback = !!configuredMaster(video) && !!fallbackUrl && url !== fallbackUrl && video.dataset.hlsUsingFallback !== '1';
      if (canFallback) {
        video.dataset.hlsUsingFallback = '1';
        setup(video);
        return;
      }
      disarmBuffer(video);
      setStatus(status, msg('streamUnavailable'), 'error');
      scheduleReconnect(key, video, status);
      return;
    }

    if (window.Hls && window.Hls.isSupported()){
      // Data-saver and slow-2g/2g/3g stay on the first rung (720p in the master).
      // Everyone else, including phones on Wi-Fi or a normal LTE link, is uncapped.
      const lowStart = preferLowStart();
      const hls = new window.Hls({
        // Stay a few finished segments behind the edge so a 4s target
        // has room to arrive on a shaky mobile link.
        liveSyncDurationCount: 5,
        lowLatencyMode: false,
        // The on-page player is ~1136 px; capping by size would lock 720p.
        capLevelToPlayerSize: false,
        // Normal links: first pick uses the 12 Mbit/s estimate, so it starts at 1440p
        // and steps down on its own if fragments come in late.
        // Do not set nextLevel/currentLevel/loadLevel: those disable ABR.
        startLevel: lowStart ? 0 : -1,
        autoLevelEnabled: true,
        testBandwidth: false,
        abrEwmaDefaultEstimate: defaultBandwidthEstimate(),
        abrBandWidthFactor: 0.8,
        abrBandWidthUpFactor: 0.6,
        abrEwmaFastLive: 3,
        abrEwmaSlowLive: 9,
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        liveBackBufferLength: 30,
        maxFragLookUpTolerance: 0.5,
        highBufferWatchdogPeriod: 3,
        lowBufferWatchdogPeriod: 1,
        enableWorker: true,
        startFragPrefetch: true,
        backBufferLength: 60,
        fragLoadingTimeOut: 20000,
        manifestLoadingTimeOut: 10000,
        levelLoadingTimeOut: 10000,
        xhrSetup: function(xhr, url){
          xhr.withCredentials = true;
          if (!url || !/\.ts(?:\?|$)/.test(url)) return;
          xhr.addEventListener('progress', function(ev){
            if (!ev.lengthComputable || !ev.total) return;
            noteBuffer(video, ev.loaded / ev.total * 100);
          });
        },
        loader: signedLoader()
      });
      hls.loadSource(withSig(url));
      hls.attachMedia(video);

      hls.on(window.Hls.Events.MANIFEST_PARSED, function(){
        // Data-saver and slow links stay on 720p. Everyone else is left uncapped.
        try {
          if (lowStart && hls.levels && hls.levels.length) {
            let cap = 0;
            for (let i = 0; i < hls.levels.length; i++) {
              const h = hls.levels[i].height || 0;
              if (h > 0 && h <= 800) cap = i;
            }
            hls.autoLevelCapping = cap;
            hls.nextLoadLevel = cap;
          }
        } catch (e) {}
        video.play().catch(()=>{});
        markConnected(key, pane, status);
      });

      hls.on(window.Hls.Events.LEVEL_SWITCHED, function(event, data){
        const level = hls.levels && data && hls.levels[data.level];
        const name = qualityName(level && level.height);
        if (name) setQualityLabel(name);
      });

      hls.on(window.Hls.Events.ERROR, function(event, data){
        if (!data || !data.fatal) return;
        if (data.response && (data.response.code === 401 || data.response.code === 403)) dropToken();
        // Only fall back if the master itself never loaded — not on a later media glitch.
        const canFallback = !!configuredMaster(video) && !!fallbackUrl && url !== fallbackUrl && video.dataset.hlsUsingFallback !== '1' && !(hls.levels && hls.levels.length);
        if (canFallback) {
          video.dataset.hlsUsingFallback = '1';
          destroyHls(key);
          setup(video);
          return;
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && !video.dataset.hlsMediaRetried) {
          video.dataset.hlsMediaRetried = '1';
          try { hls.recoverMediaError(); return; } catch (e) {}
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && !video.dataset.hlsNetRetried) {
          video.dataset.hlsNetRetried = '1';
          try { hls.startLoad(); return; } catch (e) {}
        }
        destroyHls(key);
        scheduleReconnect(key, video, status);
      });

      hlsInstances.set(key, hls);

    } else if (video.canPlayType('application/vnd.apple.mpegurl')){
      if (!video.dataset.hlsMetaBound) {
        video.dataset.hlsMetaBound = '1';
        video.addEventListener('loadedmetadata', function(){
          video.play().catch(()=>{});
          markConnected(videoKey(video), pane, status);
        });
      }
      if (!video.dataset.hlsSafariRefresh) {
        video.dataset.hlsSafariRefresh = '1';
        window.setInterval(function(){
          if (video.paused || document.hidden) return;
          if (camToken.sig && camToken.exp * 1000 - Date.now() > 120000) return;
          ensureToken(url).then(function(ok){
            if (!ok) return;
            video.src = withSig(url);
          }).catch(function(){});
        }, 60000);
      }
      video.src = withSig(url);
    } else {
      setStatus(status, msg('unsupported'), 'error');
    }
  }

  function detectAdBlockerAsync(url){
    return new Promise(resolve => {
      let settled = false;
      const script = document.createElement('script');
      const timer = setTimeout(() => finish(false), 1500);

      function finish(blocked){
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        script.onerror = null;
        script.onload = null;
        script.remove();
        resolve(blocked);
      }

      script.onerror = () => finish(true);
      script.onload = () => finish(false);
      script.src = url;
      document.body.appendChild(script);
    });
  }

  // Antiblock wall switch comes from config.toml (params.antiblockWall) via
  // data-antiblock-wall="on|off" on .camera-container. "off": no pubmatic probe,
  // no 1.5 s wait, player never hidden — stream starts for everyone.
  function antiblockWallOn(){
    const box = document.querySelector('[data-antiblock-wall]');
    return !!box && box.getAttribute('data-antiblock-wall') === 'on';
  }

  document.addEventListener('DOMContentLoaded', function(){
    if (!antiblockWallOn()) {
      videos.forEach(video => setup(video));
      return;
    }
    detectAdBlockerAsync('https://ads.pubmatic.com/AdServer/js/gshowad.js').then(isBlock => {
      videos.forEach(video => {
        const container = video.closest('.camera-container') || document;
        const adBox = container.querySelector('#adblock-message');
        if (!isBlock) {
          if (adBox) adBox.hidden = true;
          setup(video);
          return;
        }
        if (adBox) {
          if (!adBox.textContent.trim()) adBox.textContent = msg('adblock');
          adBox.hidden = false;
        }
        const pane = video.closest('.tab-pane');
        if (pane) pane.hidden = true;
        const status = container.querySelector('.status');
        setStatus(status, msg('adblock'), 'error');
      });
    });
  });

  document.addEventListener('visibilitychange', () => {
    videos.forEach(v => {
      if (document.hidden) {
        v.pause();
      } else {
        v.play().catch(() => {});
      }
    });
  });

})();

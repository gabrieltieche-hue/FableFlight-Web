/*
 * FableFlight — contrôles tactiles (surcouche tablette)
 * =====================================================
 * Aucune dépendance, aucun build. Chargé par index.html.
 *
 * Deux canaux de sortie, en parallèle :
 *
 * 1. Événements clavier synthétiques (KeyboardEvent keydown/keyup, avec
 *    `code` physique) dispatchés sur le canvas #game (ils remontent par
 *    bubbling jusqu'à window, là où winit écoute). Codes = bindings par
 *    défaut de FableFlight, vérifiés dans src/bind.rs + src/game/input.rs :
 *      W/S pitch (W = nez bas, S = nez haut), A/D roll, Q/E rudder,
 *      Shift/Ctrl gaz +/-, F/V flaps sortir/rentrer, L gear, B frein,
 *      C caméra, Espace boost, P pause.
 *    Vérifié (chantier H, winit 0.30.13) : winit écoute keydown/keyup sur
 *    le canvas #game lui-même et ne lit que `code` (jamais isTrusted) :
 *    ces événements atteignent donc le jeu. Ils restent le canal de
 *    secours tant que le Rust n'a pas accusé réception du canal n°2
 *    (FableShell.setTouchAnalog(true)) ; dès l'ack, tout synthétique
 *    s'arrête pour ne jamais doubler l'analogique.
 *
 * 2. window.FableTouch : état analogique lisible à tout moment par le wasm
 *    (via wasm-bindgen / js_sys, ou un worker) :
 *      pitch    -1..1  (+1 = tirer le manche = nez haut, comme un vrai manche)
 *      roll     -1..1  (+1 = manche à droite)
 *      rudder   -1..1  (+1 = palonnier droit, touche E)
 *      throttle  0..1  (position absolue du slider gaz)
 *      brake, boost : booléens (maintenus)
 *      flapsOut/flapsIn, gear, camera, pause, menu, back, enter,
 *        quickStart : compteurs d'impulsions monotones (le wasm compare
 *        à sa dernière valeur lue ; flaps = solde net, compat)
 *      throttleSeq : incrémenté à chaque vrai geste sur le slider gaz
 *        (le wasm n'applique le gaz absolu qu'après un geste, jamais
 *        d'office à 0 au démarrage)
 *      mode     : 'menu' | 'fly' | 'pause' | 'loading', posé par le Rust
 *        via FableShell.setTouchMode — les contrôles de vol sont masqués
 *        hors vol pour ne jamais couvrir les boutons egui du menu
 *      analog   : true quand le Rust lit ce canal (synthétique coupé)
 *      active   : true dès qu'un doigt touche un contrôle
 *    + window.FableTouch.onChange(cb) pour être notifié à chaque changement.
 *
 * Manche : zone flottante — le manche naît là où le pouce se pose dans sa
 * moitié d'écran (droit par défaut, bouton ⇄ pour inverser), suit le doigt
 * avec rayon max, retour au centre au relâcher. Deadzone 8 %, courbe expo.
 * Gaz : slider vertical absolu à gauche, il reste en position.
 * Multi-touch réel : Pointer Events + setPointerCapture par contrôle,
 * chaque doigt est suivi indépendamment (manche + gaz + frein en même temps).
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ état */
  var state = {
    pitch: 0, roll: 0, rudder: 0, throttle: 0,
    brake: false, boost: false,
    flaps: 0, flapsOut: 0, flapsIn: 0, gear: 0, camera: 0, pause: 0,
    menu: 0, back: 0, enter: 0, quickStart: 0,
    throttleSeq: 0, stickActive: false, throttleActive: false,
    mode: 'menu', analog: false,
    active: false,
    _listeners: [],
    onChange: function (cb) { state._listeners.push(cb); },
    _emit: function () {
      for (var i = 0; i < state._listeners.length; i++) {
        try { state._listeners[i](state); } catch (e) { /* ne jamais casser le tactile */ }
      }
    }
  };
  window.FableTouch = state;

  /* ------------------------------------------------- clavier synthétique */
  var KEYMAP = {
    KeyW: 'w', KeyS: 's', KeyA: 'a', KeyD: 'd', KeyQ: 'q', KeyE: 'e',
    KeyF: 'f', KeyV: 'v', KeyL: 'l', KeyB: 'b', KeyC: 'c', KeyP: 'p',
    ShiftLeft: 'Shift', ControlLeft: 'Control', Space: ' ',
    Enter: 'Enter', Escape: 'Escape'
  };
  var KEYCODE = { // legacy keyCode/which, pour les lecteurs anciens
    KeyW: 87, KeyS: 83, KeyA: 65, KeyD: 68, KeyQ: 81, KeyE: 69,
    KeyF: 70, KeyV: 86, KeyL: 76, KeyB: 66, KeyC: 67, KeyP: 80,
    ShiftLeft: 16, ControlLeft: 17, Space: 32, Enter: 13, Escape: 27
  };
  var held = Object.create(null); // code -> true si la touche synthétique est enfoncée

  function target() {
    return document.getElementById('game') || document.body;
  }
  function sendKey(code, down) {
    if (state.analog) return; // canal analogique accusé : zéro doublon
    if (!!held[code] === down) return; // pas de doublon keydown/keyup
    held[code] = down;
    var ev = new KeyboardEvent(down ? 'keydown' : 'keyup', {
      key: KEYMAP[code] || code, code: code,
      keyCode: KEYCODE[code] || 0, which: KEYCODE[code] || 0,
      bubbles: true, cancelable: true, repeat: false,
      shiftKey: code === 'ShiftLeft' ? down : !!held.ShiftLeft,
      ctrlKey: code === 'ControlLeft' ? down : !!held.ControlLeft
    });
    target().dispatchEvent(ev);
  }
  function tapKey(code) { // impulsion : down puis up après 90 ms (assez pour 1 frame à 30 fps)
    sendKey(code, true);
    setTimeout(function () { sendKey(code, false); }, 90);
  }
  function releaseAllKeys() {
    Object.keys(held).forEach(function (c) { if (held[c]) sendKey(c, false); });
  }

  /* Axes analogiques -> touches, avec hystérésis (seuil on 0.35 / off 0.20)
     pour ne pas mitrailler keydown/keyup autour du seuil. */
  function axisKeys(value, posCode, negCode) {
    if (value > 0.35) { sendKey(posCode, true); sendKey(negCode, false); }
    else if (value < -0.35) { sendKey(negCode, true); sendKey(posCode, false); }
    else if (Math.abs(value) < 0.20) { sendKey(posCode, false); sendKey(negCode, false); }
  }
  function syncAxisKeys() {
    // pitch +1 (tirer) = nez haut = touche S ; pitch -1 (pousser) = W
    axisKeys(state.pitch, 'KeyS', 'KeyW');
    axisKeys(state.roll, 'KeyD', 'KeyA');
    axisKeys(state.rudder, 'KeyE', 'KeyQ');
  }

  /* Gaz : le jeu ne connaît que Shift (monter) / Ctrl (descendre) en taux.
     On maintient donc la touche tant que la position du slider s'écarte de
     notre estimation de la manette du jeu, qu'on fait avancer à 0.5/s
     (hypothèse documentée ; le canal précis reste FableTouch.throttle 0..1
     lu par le wasm). Au relâcher du slider, on continue jusqu'à convergence
     pour que le jeu rejoigne la position demandée. */
  var throttleEstimate = 0, throttleTimer = null, lastTick = 0;
  function throttleTick(now) {
    if (state.analog) { throttleTimer = null; return; }
    var dt = Math.min(0.1, (now - lastTick) / 1000); lastTick = now;
    var diff = state.throttle - throttleEstimate;
    if (Math.abs(diff) < 0.02) {
      sendKey('ShiftLeft', false); sendKey('ControlLeft', false);
      throttleEstimate = state.throttle; throttleTimer = null; return;
    }
    if (diff > 0) { sendKey('ShiftLeft', true); sendKey('ControlLeft', false); }
    else { sendKey('ControlLeft', true); sendKey('ShiftLeft', false); }
    throttleEstimate += Math.sign(diff) * Math.min(Math.abs(diff), 0.5 * dt);
    throttleTimer = requestAnimationFrame(throttleTick);
  }
  function kickThrottle() {
    if (throttleTimer === null) { lastTick = performance.now(); throttleTimer = requestAnimationFrame(throttleTick); }
  }

  /* ------------------------------------------------------------------ DOM */
  var css = [
    '#touch{position:fixed;inset:0;z-index:20;pointer-events:none;',
    ' font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;',
    ' -webkit-user-select:none;user-select:none;-webkit-touch-callout:none}',
    '#touch.hidden{display:none}',
    '#touch.hideFlight .flightOnly{display:none !important}',
    '#touch.hideMenuBar #menuBar{display:none !important}',
    '#menuBar{position:absolute;left:50%;transform:translateX(-50%);bottom:18px;display:flex;gap:12px;pointer-events:auto}',
    '#menuBar .tbtn{min-width:118px;min-height:64px;font-size:16px;border-radius:18px}',
    '#menuBar .tbtn.primary{background:rgba(46,125,246,.85);border-color:#fff;min-width:210px}',
    '#touch .zone{position:absolute;bottom:0;height:62%;width:44%;pointer-events:auto;touch-action:none}',
    '#stickZone{right:0} #touch.swapped #stickZone{right:auto;left:0}',
    '#touch .zone{width:40%}',
    '#stickBase{position:absolute;width:168px;height:168px;margin:-84px 0 0 -84px;border-radius:50%;',
    ' border:2px solid rgba(255,255,255,.35);background:rgba(10,18,32,.28);display:none}',
    '#stickBase:before,#stickBase:after{content:"";position:absolute;background:rgba(255,255,255,.18)}',
    '#stickBase:before{left:50%;top:8%;bottom:8%;width:1px}',
    '#stickBase:after{top:50%;left:8%;right:8%;height:1px}',
    '#stickKnob{position:absolute;width:74px;height:74px;margin:-37px 0 0 -37px;border-radius:50%;',
    ' background:rgba(255,255,255,.32);border:2px solid rgba(255,255,255,.55);',
    ' box-shadow:0 4px 18px rgba(0,0,0,.35)}',
    '#stickHint{position:absolute;right:26px;bottom:26px;width:132px;height:132px;border-radius:50%;',
    ' border:2px dashed rgba(255,255,255,.28);color:rgba(255,255,255,.55);display:flex;',
    ' align-items:center;justify-content:center;text-align:center;font-size:13px;line-height:1.25}',
    '#touch.swapped #stickHint{right:auto;left:26px}',
    '#throttleWrap{position:absolute;left:18px;bottom:96px;width:74px;height:46%;pointer-events:auto;',
    ' touch-action:none;display:flex;flex-direction:column;align-items:center;gap:6px}',
    '#touch.swapped #throttleWrap{left:auto;right:18px}',
    '#throttleTrack{position:relative;flex:1;width:34px;border-radius:17px;',
    ' background:rgba(10,18,32,.38);border:2px solid rgba(255,255,255,.35)}',
    '#throttleFill{position:absolute;left:0;right:0;bottom:0;border-radius:0 0 15px 15px;',
    ' background:rgba(46,125,246,.55)}',
    '#throttleKnob{position:absolute;left:50%;width:62px;height:40px;margin:-20px 0 0 -31px;border-radius:12px;',
    ' background:rgba(255,255,255,.38);border:2px solid rgba(255,255,255,.6);',
    ' color:#fff;font-size:13px;font-weight:700;display:flex;align-items:center;justify-content:center;',
    ' text-shadow:0 1px 3px rgba(0,0,0,.6)}',
    '.tlabel{color:rgba(255,255,255,.75);font-size:12px;font-weight:700;letter-spacing:.08em;',
    ' text-shadow:0 1px 3px rgba(0,0,0,.7)}',
    '#rudderRow{position:absolute;left:14px;bottom:18px;display:flex;gap:10px;pointer-events:auto}',
    '#touch.swapped #rudderRow{left:auto;right:14px}',
    '#btnCol{position:absolute;right:14px;top:64px;display:flex;flex-direction:column;gap:10px;pointer-events:auto}',
    '#touch.swapped #btnCol{right:auto;left:14px}',
    '.tbtn{min-width:84px;min-height:64px;padding:6px 10px;border-radius:16px;touch-action:none;',
    ' border:2px solid rgba(255,255,255,.4);background:rgba(10,18,32,.42);color:#fff;',
    ' font-size:14px;font-weight:700;line-height:1.15;text-shadow:0 1px 3px rgba(0,0,0,.6);cursor:pointer}',
    '.tbtn small{display:block;font-size:11px;font-weight:600;color:rgba(255,255,255,.7)}',
    '.tbtn.on{background:rgba(46,125,246,.65);border-color:rgba(255,255,255,.85)}',
    '.tbtn.wide{min-width:96px}',
    '#touchBar{position:absolute;top:12px;left:12px;display:flex;gap:10px;pointer-events:auto}',
    '#touchBar .tbtn{min-width:52px;min-height:48px;border-radius:14px}'
  ].join('\n');

  function el(tag, id, cls, html) {
    var e = document.createElement(tag);
    if (id) e.id = id; if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  function build() {
    var style = el('style'); style.textContent = css; document.head.appendChild(style);
    var root = el('div', 'touch');

    var bar = el('div', 'touchBar');
    var hideBtn = el('button', null, 'tbtn', 'Masquer<small>contrôles</small>');
    var swapBtn = el('button', null, 'tbtn', '⇄<small>manche</small>');
    bar.appendChild(hideBtn); bar.appendChild(swapBtn); root.appendChild(bar);

    var zone = el('div', 'stickZone', 'zone flightOnly');
    var hint = el('div', 'stickHint', null, 'MANCHE<br>pose ton pouce');
    var base = el('div', 'stickBase'); var knob = el('div', 'stickKnob');
    base.appendChild(knob); zone.appendChild(hint); zone.appendChild(base); root.appendChild(zone);

    var tw = el('div', 'throttleWrap', 'flightOnly');
    tw.appendChild(el('div', null, 'tlabel', 'GAZ'));
    var track = el('div', 'throttleTrack');
    var fill = el('div', 'throttleFill'); var tknob = el('div', 'throttleKnob', null, '0 %');
    track.appendChild(fill); track.appendChild(tknob); tw.appendChild(track);
    tw.appendChild(el('div', null, 'tlabel', '0'));
    root.appendChild(tw);

    var rud = el('div', 'rudderRow', 'flightOnly');
    var rudL = el('button', null, 'tbtn wide', '◀ Palonnier<small>Q</small>');
    var rudR = el('button', null, 'tbtn wide', 'Palonnier ▶<small>E</small>');
    rud.appendChild(rudL); rud.appendChild(rudR); root.appendChild(rud);

    var col = el('div', 'btnCol', 'flightOnly');
    var bFlapsOut = el('button', null, 'tbtn', 'Volets +<small>F</small>');
    var bFlapsIn = el('button', null, 'tbtn', 'Volets −<small>V</small>');
    var bGear = el('button', null, 'tbtn', 'Train<small>L</small>');
    var bBrake = el('button', null, 'tbtn', 'Frein<small>B · maintenir</small>');
    var bBoost = el('button', null, 'tbtn', 'Boost<small>Espace · maintenir</small>');
    var bCam = el('button', null, 'tbtn', 'Caméra<small>C</small>');
    var bPause = el('button', null, 'tbtn', 'Pause<small>P · simu</small>');
    var bMenu = el('button', null, 'tbtn', 'Menu<small>Échap</small>');
    [bMenu, bFlapsOut, bFlapsIn, bGear, bBrake, bBoost, bCam, bPause].forEach(function (b) { col.appendChild(b); });
    root.appendChild(col);

    /* Barre menu : visible hors vol (menu / pause / chargement), là où les
       contrôles de vol masqués laissent les boutons egui accessibles.
       Vol rapide = départ C172 piste par défaut, consommé par le Rust
       (compteur quickStart) ; sans ack analogique, Entrée fait avancer
       le menu en secours. */
    var menuBar = el('div', 'menuBar');
    var bBack = el('button', null, 'tbtn', '◀ Retour<small>Échap</small>');
    var bQuick = el('button', null, 'tbtn primary', '▶ Vol rapide<small>C172 · piste Cannes</small>');
    var bEnter = el('button', null, 'tbtn', 'Entrée ▶<small>valider</small>');
    [bBack, bQuick, bEnter].forEach(function (b) { menuBar.appendChild(b); });
    root.appendChild(menuBar);
    document.body.appendChild(root);

    var buttonsDown = 0;
    function updateActive() {
      state.active = state.stickActive || state.throttleActive || buttonsDown > 0;
    }

    /* ---------------------------------------------------------- manche */
    var stickId = null, cx = 0, cy = 0;
    var RADIUS = 84, DEAD = 0.08;
    function shape(v) { // deadzone + expo douce, conserve le signe et le max
      var a = Math.abs(v);
      if (a < DEAD) return 0;
      var t = (a - DEAD) / (1 - DEAD);
      return Math.sign(v) * (0.65 * t + 0.35 * t * t * t);
    }
    function stickMove(e) {
      var dx = e.clientX - cx, dy = e.clientY - cy;
      var len = Math.hypot(dx, dy);
      if (len > RADIUS) { dx *= RADIUS / len; dy *= RADIUS / len; }
      knob.style.left = (84 + dx) + 'px'; knob.style.top = (84 + dy) + 'px';
      state.roll = shape(dx / RADIUS);
      state.pitch = shape(dy / RADIUS); // tirer vers soi (dy>0) => pitch +1 = nez haut, comme un vrai manche
      syncAxisKeys(); state._emit();
    }
    function stickEnd() {
      stickId = null; base.style.display = 'none'; hint.style.display = 'flex';
      state.pitch = 0; state.roll = 0; state.stickActive = false; updateActive();
      syncAxisKeys(); state._emit();
    }
    zone.addEventListener('pointerdown', function (e) {
      if (stickId !== null) return;
      stickId = e.pointerId; cx = e.clientX; cy = e.clientY;
      try { zone.setPointerCapture(e.pointerId); } catch (err) {}
      var r = zone.getBoundingClientRect();
      base.style.display = 'block'; hint.style.display = 'none';
      base.style.left = (cx - r.left) + 'px'; base.style.top = (cy - r.top) + 'px';
      knob.style.left = '84px'; knob.style.top = '84px';
      state.stickActive = true; updateActive(); state._emit();
      e.preventDefault();
    });
    zone.addEventListener('pointermove', function (e) {
      if (e.pointerId === stickId) { stickMove(e); e.preventDefault(); }
    });
    ['pointerup', 'pointercancel'].forEach(function (t) {
      zone.addEventListener(t, function (e) { if (e.pointerId === stickId) stickEnd(); });
    });

    /* ------------------------------------------------------------- gaz */
    var thrId = null;
    function throttleFromEvent(e) {
      var r = track.getBoundingClientRect();
      var v = 1 - (e.clientY - r.top) / r.height;
      state.throttle = Math.max(0, Math.min(1, v));
      state.throttleSeq++; // vrai geste : le Rust peut appliquer le gaz absolu
      renderThrottle(); kickThrottle(); state._emit();
    }
    function renderThrottle() {
      var pct = Math.round(state.throttle * 100);
      fill.style.height = pct + '%';
      tknob.style.top = (100 - pct) + '%';
      tknob.textContent = pct + ' %';
    }
    tw.addEventListener('pointerdown', function (e) {
      thrId = e.pointerId; try { tw.setPointerCapture(e.pointerId); } catch (err) {}
      state.throttleActive = true; updateActive(); throttleFromEvent(e); e.preventDefault();
    });
    tw.addEventListener('pointermove', function (e) {
      if (e.pointerId === thrId) { throttleFromEvent(e); e.preventDefault(); }
    });
    ['pointerup', 'pointercancel'].forEach(function (t) {
      tw.addEventListener(t, function (e) { if (e.pointerId === thrId) { thrId = null; state.throttleActive = false; updateActive(); kickThrottle(); state._emit(); } });
    });
    renderThrottle();

    /* ---------------------------------------------------------- boutons */
    function holdButton(btn, on, off) {
      var id = null;
      btn.addEventListener('pointerdown', function (e) {
        id = e.pointerId; try { btn.setPointerCapture(e.pointerId); } catch (err) {}
        btn.classList.add('on'); buttonsDown++; updateActive(); on(); state._emit(); e.preventDefault();
      });
      ['pointerup', 'pointercancel'].forEach(function (t) {
        btn.addEventListener(t, function (e) {
          if (e.pointerId !== id) return; id = null;
          btn.classList.remove('on'); buttonsDown = Math.max(0, buttonsDown - 1); updateActive(); off(); state._emit();
        });
      });
    }
    function tapButton(btn, fn) {
      btn.addEventListener('pointerdown', function (e) {
        btn.classList.add('on'); fn(); state._emit(); e.preventDefault();
        setTimeout(function () { btn.classList.remove('on'); }, 160);
      });
    }
    holdButton(rudL, function () { state.rudder = -1; syncAxisKeys(); },
                     function () { if (state.rudder < 0) state.rudder = 0; syncAxisKeys(); });
    holdButton(rudR, function () { state.rudder = 1; syncAxisKeys(); },
                     function () { if (state.rudder > 0) state.rudder = 0; syncAxisKeys(); });
    holdButton(bBrake, function () { state.brake = true; sendKey('KeyB', true); },
                       function () { state.brake = false; sendKey('KeyB', false); });
    holdButton(bBoost, function () { state.boost = true; sendKey('Space', true); },
                       function () { state.boost = false; sendKey('Space', false); });
    tapButton(bFlapsOut, function () { state.flaps++; state.flapsOut++; tapKey('KeyF'); });
    tapButton(bFlapsIn, function () { state.flaps--; state.flapsIn++; tapKey('KeyV'); });
    tapButton(bGear, function () { state.gear++; tapKey('KeyL'); });
    tapButton(bCam, function () { state.camera++; tapKey('KeyC'); });
    tapButton(bPause, function () { state.pause++; tapKey('KeyP'); });
    tapButton(bMenu, function () { state.menu++; tapKey('Escape'); });
    tapButton(bBack, function () { state.back++; tapKey('Escape'); });
    tapButton(bEnter, function () { state.enter++; tapKey('Enter'); });
    tapButton(bQuick, function () {
      state.quickStart++;
      /* v10: a tap is never mute — immediate visible feedback, the
         Rust prep overlay takes over from here. */
      bQuick.innerHTML = '⏳ Préparation du vol…<small>C172 · piste Cannes</small>';
      bQuick.classList.add('on');
      if (window.FableShell && FableShell.showPrep) {
        FableShell.setProgress(0.05, 'Préparation du vol…');
        FableShell.showPrep();
      }
      if (!state.analog) tapKey('Enter'); // secours vieux wasm : avancer le menu
    });

    hideBtn.addEventListener('click', function () { setVisible(false); });
    swapBtn.addEventListener('click', function () { root.classList.toggle('swapped'); });

    /* Onglet caché / perte de focus : ne jamais laisser une touche coincée. */
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { releaseAllKeys(); state.pitch = state.roll = state.rudder = 0; state.brake = state.boost = false; state.stickActive = state.throttleActive = false; buttonsDown = 0; updateActive(); state._emit(); }
    });
    window.addEventListener('blur', releaseAllKeys);

    /* API publique du shell. Modes posés par le Rust via
       FableShell.setTouchMode (index.html relaie) ; avant tout signal,
       'menu' : seule la barre menu est là, le menu egui reste cliquable. */
    var manualHidden = false, forced = false;
    function applyVisibility() {
      var flight = state.mode === 'fly' || forced;
      root.classList.toggle('hidden', manualHidden);
      root.classList.toggle('hideFlight', !flight);
      root.classList.toggle('hideMenuBar', state.mode === 'fly' && !forced);
      var showBtn = document.getElementById('showTouch');
      if (showBtn) showBtn.style.display = manualHidden ? 'block' : 'none';
    }
    function setVisible(v) {
      manualHidden = !v;
      if (v) forced = true; // bouton « Contrôles » : montrer le vol, même au menu
      if (!v) releaseAllKeys();
      applyVisibility();
    }
    function setMode(m) {
      if (['menu', 'fly', 'pause', 'loading'].indexOf(m) < 0) return;
      var changed = state.mode !== m;
      state.mode = m;
      if (changed) {
        forced = false; manualHidden = false;
        if (m === 'menu') {
          bQuick.innerHTML = '▶ Vol rapide<small>C172 · piste Cannes</small>';
          bQuick.classList.remove('on');
        }
        if (m !== 'fly') {
          releaseAllKeys();
          state.pitch = state.roll = state.rudder = 0;
          state.brake = state.boost = false;
        }
      }
      applyVisibility(); state._emit();
    }
    window.FableTouchUI = {
      show: function () { setVisible(true); },
      hide: function () { setVisible(false); },
      toggle: function () { setVisible(manualHidden); },
      isVisible: function () { return !manualHidden; },
      setMode: setMode,
      getMode: function () { return state.mode; },
      /* Ack du Rust : il lit FableTouch chaque frame, on coupe tout
         synthétique (axes, gaz, boutons, Entrée/Échap) anti-doublon. */
      setAnalog: function (v) {
        state.analog = !!v;
        if (state.analog) {
          releaseAllKeys();
          if (throttleTimer !== null) { cancelAnimationFrame(throttleTimer); throttleTimer = null; }
        }
        state._emit();
      },
      /* engage=true : geste utilisateur (throttleSeq++) ; sinon simple
         synchro d'affichage par le Rust, sans appliquer le gaz. */
      setThrottle: function (v, engage) {
        state.throttle = Math.max(0, Math.min(1, v));
        if (engage) { state.throttleSeq++; kickThrottle(); }
        renderThrottle(); state._emit();
      }
    };
    /* Masqués d'office si l'appareil n'a pas de tactile (desktop) :
       ?touch=1 force les contrôles de vol (test sans wasm). */
    var force = /[?&]touch=1/.test(location.search);
    if (force) { forced = true; }
    else if (!window.matchMedia('(pointer: coarse)').matches) manualHidden = true;
    applyVisibility();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();

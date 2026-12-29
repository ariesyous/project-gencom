// The web player's controls: start screen, progress bar, captions, episode list.
// Loaded in <head> by the Web export preset (html/head_include), before the
// Godot engine. The show itself runs in main.gd; the two sides talk like this:
//
//   page -> Godot   godotPlayerCommand(name, value)   play | pause | resume | seek | load | volume
//   Godot -> page   godotPlayerReady(pacing)          once, when the engine is up
//                   godotPlayerState(state)           ~10x a second and after every command
//                   playerInitialEpisode()            which episode to open with
//                   __webFetch*                       network helpers (see _web_fetch in main.gd)
(function () {
	'use strict';

	var SCENES = { apartment: 'The apartment', coffee_shop: "Timmy Ho's", grocery: 'No Thrills' };
	var ACTORS = { A: 'Alan', B: 'Bridgette', K: 'Kessler' };
	var ICONS = {
		play: 'M8 5v14l11-7z',
		pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
		replay: 'M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z',
		prev: 'M6 6h2v12H6zM9.500 12l8.500 6V6z',
		next: 'M16 6h2v12h-2zM6 18l8.500-6L6 6z',
		volume: 'M3 9v6h4l5 5V4L7 9zM16.500 12A4.500 4.500 0 0 0 14 8v8a4.500 4.500 0 0 0 2.500-4zM14 3.200v2.100a7 7 0 0 1 0 13.400v2.100a9 9 0 0 0 0-17.600z',
		muted: 'M3 9v6h4l5 5V4L7 9zM21 9.400 19.600 8 17 10.600 14.400 8 13 9.400l2.600 2.600-2.600 2.600 1.400 1.400 2.600-2.600 2.600 2.600 1.400-1.400-2.600-2.600z',
		cc: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm6.500 6V9.500h-5v5h5V13H9v.200H7v-2.400h2v.200zm8 0V9.500h-5v5h5V13H17v.200h-2v-2.400h2v.200z',
		list: 'M3 6h13v2H3zM3 11h13v2H3zM3 16h9v2H3zM16 13v7l6-3.500z',
		full: 'M5 14H3v7h7v-2H5zM3 10h2V5h5V3H3zM19 19h-5v2h7v-7h-2zM14 3v2h5v5h2V3z',
		unfull: 'M3 16h5v5h2v-7H3zM8 8H3v2h7V3H8zM14 21h2v-5h5v-2h-7zM16 8V3h-2v7h7V8z',
		close: 'M19 6.400 17.600 5 12 10.600 6.400 5 5 6.400l5.600 5.600L5 17.600 6.400 19l5.600-5.600 5.600 5.600 1.400-1.400-5.600-5.600z'
	};

	// ---- Browser helpers used by main.gd ------------------------------------
	// Godot's own HTTPRequest can't be used on the web here: static hosts gzip
	// every response, fetch() already decompresses it, and Godot's HTTPClient
	// then tries to gunzip it again and fails. main.gd polls __webFetchResults.
	window.__webFetchResults = {};
	var cancelled = {};
	function report(id, promise) {
		promise.then(function (data) { return { ok: true, data: data }; }, function (e) {
			return { ok: false, data: String(e) };
		}).then(function (result) {
			if (cancelled[id]) delete cancelled[id];
			else window.__webFetchResults[id] = result;
		});
	}
	function get(url) {
		return fetch(url).then(function (r) {
			if (!r.ok) throw new Error('HTTP ' + r.status);
			return r;
		});
	}
	window.__webFetchCancel = function (id) {
		if (window.__webFetchResults[id]) delete window.__webFetchResults[id];
		else cancelled[id] = true;
	};
	window.__webFetchText = function (id, url) {
		report(id, get(url).then(function (r) { return r.text(); }));
	};
	window.__webFetchBinary = function (id, url) {
		report(id, get(url).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
			var bytes = new Uint8Array(buf), binary = '', chunk = 0x8000;
			for (var i = 0; i < bytes.length; i += chunk) {
				binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
			}
			return btoa(binary);
		}));
	};

	// Browsers keep audio suspended until a user gesture. Godot only resumes it
	// for input on its canvas, which our controls cover, so keep hold of its
	// AudioContext and resume it on any gesture anywhere.
	var audioContexts = [];
	['AudioContext', 'webkitAudioContext'].forEach(function (name) {
		var Original = window[name];
		if (!Original) return;
		window[name] = new Proxy(Original, {
			construct: function (target, args) {
				var ctx = new target(...args);
				audioContexts.push(ctx);
				return ctx;
			}
		});
	});
	function unlockAudio() {
		audioContexts.forEach(function (ctx) { if (ctx.state !== 'running') ctx.resume(); });
	}
	['pointerup', 'touchend', 'click', 'keydown'].forEach(function (type) {
		window.addEventListener(type, unlockAudio, true);
	});

	// ---- State ----------------------------------------------------------------
	var episodes = [];       // manifest entries, oldest first
	var docs = {};           // episode id -> promise of its episode.json
	var pacing = null;       // seconds per event type, from main.gd
	var selected = '';       // episode shown in the UI
	var timeline = null;     // of the selected episode, once known
	var state = null;        // last state from Godot
	var started = false;     // the viewer has pressed play
	var dragPos = null;      // seconds, while scrubbing
	var ui = {};
	var idleTimer = 0;

	var prefs = { volume: 1, muted: false, captions: true };
	try { Object.assign(prefs, JSON.parse(localStorage.getItem('player') || '{}')); } catch (e) { /* private mode */ }
	function savePrefs() {
		try { localStorage.setItem('player', JSON.stringify(prefs)); } catch (e) { /* private mode */ }
	}

	function command(name, value) {
		if (window.godotPlayerCommand) window.godotPlayerCommand(name, value === undefined ? null : value);
	}
	function clock(s) {
		s = Math.max(0, Math.floor(s));
		return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
	}
	function entry(id) { return episodes.find(function (e) { return e.id === id; }); }
	function number(id) { return parseInt(String(id).replace(/\D/g, ''), 10) || id; }
	function neighbour(step) {
		var i = episodes.findIndex(function (e) { return e.id === selected; });
		return i < 0 ? null : episodes[(i + step + episodes.length) % episodes.length];
	}

	function loadDoc(id) {
		if (!docs[id]) {
			docs[id] = get(entry(id).path).then(function (r) { return r.json(); });
			docs[id].catch(function () { delete docs[id]; });
		}
		return docs[id];
	}

	// Lay an episode out in time, the same way _build_timeline does in main.gd.
	function buildTimeline(doc) {
		var t = 0, scene = 'apartment', chapters = [], lines = [], laughs = [], opening = 0;
		doc.events.forEach(function (ev) {
			// A scene change or stinger leads into the skit after it.
			if (ev.type === 'set_scene' || ev.type === 'play_stinger') opening = t;
			if (ev.type === 'set_scene') scene = ev.scene;
			if (ev.type === 'skit_boundary') {
				chapters.push({ start: opening, scene: scene });
			}
			if (ev.type === 'play_audio') lines.push({ start: t, end: t + ev.duration_s, actor: ev.actor, text: ev.text });
			if (ev.type === 'trigger_laugh') laughs.push(t);
			t += (pacing[ev.type] || 0) + (ev.duration_s || 0);
			if (ev.type !== 'set_scene' && ev.type !== 'play_stinger') opening = t;
		});
		if (!chapters.length || chapters[0].start > 0) chapters.unshift({ start: 0, scene: scene });
		chapters.forEach(function (c, i) { c.end = i + 1 < chapters.length ? chapters[i + 1].start : t; });
		return { length: t, chapters: chapters, lines: lines, laughs: laughs };
	}
	function chapterAt(t) {
		var found = 0;
		timeline.chapters.forEach(function (c, i) { if (t >= c.start) found = i; });
		return found;
	}
	function chapterName(i) {
		return 'Scene ' + (i + 1) + ' · ' + (SCENES[timeline.chapters[i].scene] || timeline.chapters[i].scene);
	}

	// ---- DOM --------------------------------------------------------------------
	function el(tag, props, children) {
		var node = document.createElement(tag);
		Object.keys(props || {}).forEach(function (k) {
			if (k === 'class') node.className = props[k];
			else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), props[k]);
			else node.setAttribute(k, props[k]);
		});
		(children || []).forEach(function (c) { node.append(c); });
		return node;
	}
	function icon(name) {
		var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		var path = document.createElementNS(svg.namespaceURI, 'path');
		path.setAttribute('d', ICONS[name]);
		path.setAttribute('fill-rule', 'evenodd');
		svg.append(path);
		return svg;
	}
	function button(name, label, onclick, cls) {
		return el('button', { type: 'button', 'aria-label': label, title: label, onclick: onclick, class: cls || '' }, [icon(name)]);
	}
	function setIcon(btn, name, label) {
		if (btn.dataset.icon === name) return;
		btn.dataset.icon = name;
		btn.replaceChildren(icon(name));
		btn.title = label;
		btn.setAttribute('aria-label', label);
	}

	function build() {
		ui.root = el('div', { id: 'player' }, [
			ui.stage = el('div', { class: 'p-stage', tabindex: '-1' }),
			ui.title = el('div', { class: 'p-title' }),
			ui.spinner = el('div', { class: 'p-spinner', hidden: '' }),
			ui.caption = el('div', { class: 'p-caption', hidden: '' }),
			ui.error = el('div', { class: 'p-error', role: 'alert', hidden: '' }, ["This episode didn't load. Retrying…"]),
			ui.next = el('div', { class: 'p-next', hidden: '' }, [
				ui.nextIn = el('small'),
				ui.nextTitle = el('p'),
				el('div', {}, [
					el('button', { type: 'button', class: 'p-solid', onclick: function () { select(state.next); } }, ['Play now']),
					el('button', { type: 'button', class: 'p-outline', onclick: function () { command('pause'); } }, ['Cancel'])
				])
			]),
			ui.controls = el('div', { class: 'p-controls' }, [
				ui.bar = el('div', { class: 'p-bar', role: 'slider', tabindex: '0', 'aria-label': 'Seek', 'aria-valuemin': '0' }, [
					ui.segs = el('div'),
					ui.thumb = el('div', { class: 'p-thumb' }),
					ui.tip = el('div', { class: 'p-tip', hidden: '' })
				]),
				el('div', { class: 'p-row' }, [
					button('prev', 'Previous episode (Shift+P)', function () { step(-1); }),
					ui.play = button('play', 'Play (Space)', togglePlay),
					button('next', 'Next episode (Shift+N)', function () { step(1); }),
					ui.mute = button('volume', 'Mute (M)', toggleMute),
					ui.vol = el('input', { class: 'p-vol', type: 'range', min: '0', max: '1', step: '0.05', 'aria-label': 'Volume', oninput: function () {
						prefs.volume = Number(ui.vol.value);
						prefs.muted = false;
						applyVolume();
					} }),
					ui.time = el('span', { class: 'p-time' }),
					ui.chapter = el('span', { class: 'p-chapter' }),
					el('span', { class: 'p-gap' }),
					ui.cc = button('cc', 'Captions (C)', toggleCaptions, 'p-cc'),
					ui.listBtn = el('button', { type: 'button', class: 'p-episodes-btn', 'aria-label': 'Episodes', 'aria-expanded': 'false', onclick: function () { showList(ui.drawer.hidden); } },
						[icon('list'), el('span', {}, ['Episodes'])]),
					ui.full = button('full', 'Full screen (F)', toggleFullscreen)
				])
			]),
			ui.start = el('div', { class: 'p-start' }, [
				el('h1', {}, ['Alan & Bridgette']),
				el('p', {}, ['An AI-written sitcom set in Toronto']),
				ui.startPlay = button('play', 'Play', begin, 'p-big'),
				ui.startEp = el('p', { class: 'p-start-ep' }),
				el('button', { type: 'button', class: 'p-outline', onclick: function () { showList(true); } }, ['Browse episodes']),
				ui.load = el('p', { class: 'p-load', role: 'status' })
			]),
			ui.drawer = el('aside', { class: 'p-drawer', 'aria-label': 'Episodes', hidden: '' }, [
				el('header', {}, [el('h2', {}, ['Episodes']), button('close', 'Close', function () { showList(false); }, 'p-close')]),
				ui.list = el('ol', { class: 'p-list' })
			])
		]);
		document.body.append(ui.root);

		if (!document.fullscreenEnabled && !document.webkitFullscreenEnabled) ui.full.hidden = true;
		bindStage();
		bindBar();
		bindKeys();
		ui.root.addEventListener('pointermove', wake);
		ui.root.addEventListener('focusin', wake);
		// Don't leave focus on a control used by mouse or touch: it would grow a
		// focus ring, and stop the controls fading, at the next key press.
		ui.controls.addEventListener('click', function (e) {
			if (e.detail && ui.controls.contains(document.activeElement)) document.activeElement.blur();
		});
		document.addEventListener('fullscreenchange', function () {
			setIcon(ui.full, document.fullscreenElement ? 'unfull' : 'full', document.fullscreenElement ? 'Exit full screen (F)' : 'Full screen (F)');
		});

		// A hidden tab stops rendering, which would freeze the show but not its
		// sound, so pause and pick up again when the viewer comes back.
		var pausedByTab = false;
		document.addEventListener('visibilitychange', function () {
			if (document.hidden) {
				pausedByTab = !!state && started && !state.paused;
				if (pausedByTab) command('pause');
			} else if (pausedByTab) {
				pausedByTab = false;
				command('resume');
			}
		});
		applyVolume();
		renderCaptionsButton();
		watchEngineLoad();
	}

	// ---- Actions ----------------------------------------------------------------
	function begin() {
		started = true;
		if (state) {
			ui.start.hidden = true;
			command('play');
			wake();
		}
		render();
	}
	function togglePlay() {
		if (!started) return begin();
		if (state) command(state.paused ? 'play' : 'pause');
		wake();
	}
	function seek(t) {
		if (!state || !timeline) return;
		command('seek', Math.min(Math.max(t, 0), timeline.length));
		wake();
	}
	function step(dir) {
		var e = neighbour(dir);
		if (e) select(e.id);
	}
	function select(id) {
		show(id);
		started = true;
		if (state) {
			ui.start.hidden = true;
			command('load', id);
		}
		wake();
		render();
	}
	function toggleMute() {
		prefs.muted = !prefs.muted;
		if (!prefs.muted && prefs.volume === 0) prefs.volume = 0.5;
		applyVolume();
		wake();
	}
	function applyVolume() {
		var v = prefs.muted ? 0 : prefs.volume;
		command('volume', v);
		ui.vol.value = v;
		setIcon(ui.mute, v > 0 ? 'volume' : 'muted', v > 0 ? 'Mute (M)' : 'Unmute (M)');
		savePrefs();
	}
	function toggleCaptions() {
		prefs.captions = !prefs.captions;
		savePrefs();
		renderCaptionsButton();
		render();
		wake();
	}
	function renderCaptionsButton() { ui.cc.setAttribute('aria-pressed', String(prefs.captions)); }
	function toggleFullscreen() {
		var d = document, root = d.documentElement;
		if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
		else if (!ui.full.hidden) (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
	}

	// Controls fade out during playback until the viewer moves or tabs.
	function wake() {
		ui.root.classList.remove('idle');
		clearTimeout(idleTimer);
		idleTimer = setTimeout(maybeIdle, 3000);
	}
	function maybeIdle() {
		if (!started || !state || state.paused || state.next || dragPos !== null || !ui.drawer.hidden ||
			ui.controls.querySelector(':focus-visible')) return wake();
		ui.root.classList.add('idle');
	}

	function bindStage() {
		// Noted on press: by the time of the click, a move or focus has woken the UI.
		var wasIdle = false;
		ui.stage.addEventListener('pointerdown', function () { wasIdle = ui.root.classList.contains('idle'); });
		ui.stage.addEventListener('click', function (e) {
			if (!ui.drawer.hidden) return showList(false);
			// On touch the first tap only brings the controls back.
			if (e.pointerType === 'touch' && wasIdle) return wake();
			togglePlay();
		});
		ui.stage.addEventListener('dblclick', toggleFullscreen);
	}

	function bindBar() {
		function at(e) {
			var r = ui.bar.getBoundingClientRect();
			return Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1) * timeline.length;
		}
		ui.bar.addEventListener('pointerdown', function (e) {
			if (!timeline || e.button) return;
			ui.bar.setPointerCapture(e.pointerId);
			ui.bar.classList.add('drag');
			dragPos = at(e);
			showTip(dragPos);
			render();
		});
		ui.bar.addEventListener('pointermove', function (e) {
			if (!timeline) return;
			showTip(at(e));
			if (dragPos === null) return;
			dragPos = at(e);
			render();
		});
		function end(commit) {
			return function () {
				if (dragPos === null) return;
				var t = dragPos;
				dragPos = null;
				ui.bar.classList.remove('drag');
				hideTip();
				if (commit) seek(t);
				render();
			};
		}
		ui.bar.addEventListener('pointerup', end(true));
		ui.bar.addEventListener('pointercancel', end(false));
		ui.bar.addEventListener('pointerleave', function () { if (dragPos === null) hideTip(); });
	}
	function showTip(t) {
		var i = chapterAt(t);
		var line = timeline.lines.find(function (l) { return t < l.end; });
		if (line && line.start >= timeline.chapters[i].end) line = null;
		ui.tip.replaceChildren(el('strong', {}, [clock(t)]), el('em', {}, [chapterName(i)]));
		if (line) ui.tip.append(el('p', {}, [ACTORS[line.actor] + ': ' + line.text]));
		ui.tip.hidden = false;
		var width = ui.bar.clientWidth, half = ui.tip.offsetWidth / 2;
		ui.tip.style.left = Math.min(Math.max(t / timeline.length * width - half, 0), width - half * 2) + 'px';
		Array.from(ui.segs.querySelectorAll('.p-seg')).forEach(function (s, n) { s.classList.toggle('hot', n === i); });
	}
	function hideTip() {
		ui.tip.hidden = true;
		ui.segs.querySelectorAll('.hot').forEach(function (s) { s.classList.remove('hot'); });
	}

	function bindKeys() {
		window.addEventListener('keydown', function (e) {
			if (e.ctrlKey || e.metaKey || e.altKey) return;
			var tag = e.target.tagName, key = e.key.toLowerCase();
			if (key === 'escape') { if (!ui.drawer.hidden) showList(false); return; }
			if (tag === 'BUTTON' && (key === ' ' || key === 'enter')) return;  // the button's own click
			if (tag === 'INPUT' && key.indexOf('arrow') === 0) return;         // the volume slider
			var pos = state ? state.pos : 0;
			if (key === ' ' || key === 'k') togglePlay();
			else if (key === 'arrowleft') seek(pos - 5);
			else if (key === 'arrowright') seek(pos + 5);
			else if (key === 'home') seek(0);
			else if (key === 'm') toggleMute();
			else if (key === 'c') toggleCaptions();
			else if (key === 'f') toggleFullscreen();
			else if (key === 'n' && e.shiftKey) step(1);
			else if (key === 'p' && e.shiftKey) step(-1);
			else return;
			e.preventDefault();
			e.stopPropagation();
		}, true);
	}

	// ---- Episode list -------------------------------------------------------------
	function buildList() {
		var details = new IntersectionObserver(function (seen) {
			seen.forEach(function (s) {
				if (!s.isIntersecting || !pacing) return;
				details.unobserve(s.target);
				describe(s.target);
			});
		}, { root: ui.list });
		ui.list.replaceChildren.apply(ui.list, episodes.map(function (e) {
			var b = el('button', { type: 'button', class: 'p-ep', 'data-id': e.id, onclick: function () { showList(false); select(e.id); } }, [
				el('span', {}, [String(number(e.id))]),
				el('strong', {}, [e.theme || e.id]),
				el('small', {}, [airDate(e)])
			]);
			return el('li', {}, [b]);
		}));
		ui.observeList = function () {
			ui.list.querySelectorAll('.p-ep').forEach(function (b) { if (!b.dataset.done) details.observe(b); });
		};
	}
	function airDate(e) {
		var d = new Date(e.aired_at);
		return isNaN(d) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
	}
	function describe(b) {
		b.dataset.done = '1';
		loadDoc(b.dataset.id).then(function (doc) {
			var t = buildTimeline(doc);
			var places = t.chapters.map(function (c) { return SCENES[c.scene] || c.scene; });
			places = places.filter(function (p, i) { return places.indexOf(p) === i; });
			b.querySelector('small').textContent = [clock(t.length), airDate(entry(b.dataset.id)), places.join(', ')].filter(Boolean).join(' · ');
		}).catch(function () { delete b.dataset.done; });
	}
	function showList(open) {
		ui.drawer.hidden = !open;
		ui.listBtn.setAttribute('aria-expanded', String(open));
		if (open) {
			if (ui.observeList) ui.observeList();
			var current = ui.list.querySelector('[aria-current="true"]');
			if (current) {
				current.scrollIntoView({ block: 'center' });
				current.focus({ preventScroll: true });
			}
		} else if (started) {
			ui.stage.focus({ preventScroll: true });
		}
		wake();
	}

	// ---- Rendering ------------------------------------------------------------------
	// Switch the UI to an episode: title, URL, list highlight, progress bar.
	function show(id) {
		var e = entry(id);
		if (!e) return;
		if (id !== selected) {
			selected = id;
			timeline = null;
			ui.segs.replaceChildren();
			hideTip();
			ui.title.replaceChildren(el('span', {}, ['Episode ' + number(id)]), e.theme || id);
			ui.startEp.textContent = 'Episode ' + number(id) + ': ' + (e.theme || id);
			document.title = (e.theme || id) + ' · Alan & Bridgette';
			var url = new URL(location.href);
			url.searchParams.set('ep', id);
			history.replaceState(null, '', url);
			ui.list.querySelectorAll('.p-ep').forEach(function (b) { b.setAttribute('aria-current', String(b.dataset.id === id)); });
		}
		if (!timeline && pacing) {
			loadDoc(id).then(function (doc) {
				if (id !== selected || timeline) return;
				timeline = buildTimeline(doc);
				renderBar();
				render();
			}).catch(function () { /* main.gd reports the failure and retries */ });
		}
	}
	function renderBar() {
		var pct = function (t) { return t / timeline.length * 100; };
		var last = timeline.chapters.length - 1;
		ui.segs.replaceChildren.apply(ui.segs, timeline.chapters.map(function (c, i) {
			return el('div', { class: 'p-seg', style: 'left:' + pct(c.start) + '%;width:calc(' + pct(c.end - c.start) + '% - ' + (i < last ? 3 : 0) + 'px)' }, [el('i')]);
		}).concat(timeline.laughs.map(function (t) {
			return el('div', { class: 'p-laugh', style: 'left:' + pct(t) + '%' });
		})));
		ui.bar.setAttribute('aria-valuemax', String(Math.round(timeline.length)));
	}

	function render() {
		var ended = !!(state && state.next);
		var playing = !!(state && !state.paused);
		setIcon(ui.play, playing ? 'pause' : ended ? 'replay' : 'play', playing ? 'Pause (Space)' : ended ? 'Replay (Space)' : 'Play (Space)');
		ui.error.hidden = !(started && state && state.error);
		ui.spinner.hidden = !(started && state && state.buffering && !state.error);

		ui.next.hidden = !(ended && playing);
		if (ended && playing) {
			var e = entry(state.next);
			ui.nextIn.textContent = 'Up next in ' + Math.ceil(state.next_in);
			ui.nextTitle.textContent = e ? e.theme : state.next;
		}

		if (!timeline) {
			ui.time.textContent = ui.chapter.textContent = '';
			ui.thumb.style.left = '0';
			ui.caption.hidden = true;
			return;
		}
		var pos = dragPos !== null ? dragPos : state ? state.pos : 0;
		pos = Math.min(pos, timeline.length);
		var chapter = chapterAt(pos);
		ui.thumb.style.left = pos / timeline.length * 100 + '%';
		ui.segs.querySelectorAll('.p-seg i').forEach(function (fill, i) {
			var c = timeline.chapters[i];
			fill.style.width = Math.min(Math.max((pos - c.start) / (c.end - c.start), 0), 1) * 100 + '%';
		});
		ui.time.textContent = clock(pos) + ' / ' + clock(timeline.length);
		ui.chapter.textContent = chapterName(chapter);
		ui.bar.setAttribute('aria-valuenow', String(Math.round(pos)));
		ui.bar.setAttribute('aria-valuetext', clock(pos) + ' of ' + clock(timeline.length) + ', ' + chapterName(chapter));

		var line = started && prefs.captions && timeline.lines.find(function (l) { return pos >= l.start && pos < l.end; });
		ui.caption.hidden = !line;
		if (line && ui.caption.dataset.line !== selected + line.start) {
			ui.caption.dataset.line = selected + line.start;
			ui.caption.replaceChildren(el('b', {}, [ACTORS[line.actor] + ': ']), line.text);
		}
	}

	// ---- Called by Godot ---------------------------------------------------------------
	window.playerInitialEpisode = function () { return selected; };
	window.godotPlayerReady = function (json) {
		pacing = JSON.parse(json);
		applyVolume();
		if (selected) show(selected);
		if (!ui.drawer.hidden && ui.observeList) ui.observeList();
	};
	window.godotPlayerState = function (json) {
		var first = !state;
		state = JSON.parse(json);
		if (first) {
			ui.start.classList.add('ready');
			ui.load.textContent = '';
			if (started) {
				// Play was pressed, maybe on another episode, while still loading.
				ui.start.hidden = true;
				if (selected && state.ep && state.ep !== selected) command('load', selected);
				else command('play');
				wake();
				return;
			}
		}
		if (state.ep && state.ep !== selected) show(state.ep);
		render();
	};

	// Mirror the engine's own download progress (and any failure) on the start screen.
	function watchEngineLoad() {
		var timer = setInterval(function () {
			var bar = document.getElementById('status-progress');
			var notice = document.getElementById('status-notice');
			if (state) return clearInterval(timer);
			if (notice && notice.style.display === 'block') {
				ui.load.textContent = notice.innerText;
				ui.startPlay.hidden = true;
				return clearInterval(timer);
			}
			var pct = bar && bar.hasAttribute('value') ? Math.round(bar.value / bar.max * 100) : 0;
			ui.load.textContent = pct && pct < 100 ? 'Loading the set… ' + pct + '%' : started ? 'Starting…' : 'Loading the set…';
		}, 200);
	}

	document.addEventListener('DOMContentLoaded', function () {
		build();
		get('shows/manifest.json').then(function (r) { return r.json(); }).then(function (m) {
			episodes = (m.episodes || []).slice().sort(function (a, b) { return String(a.aired_at).localeCompare(String(b.aired_at)); });
			buildList();
			var wanted = selected || (state && state.ep) || new URLSearchParams(location.search).get('ep');
			var pick = entry(wanted) || episodes[Math.floor(Math.random() * episodes.length)];
			if (pick) show(pick.id);
		}).catch(function (e) { console.warn('manifest fetch failed', e); });
	});
})();

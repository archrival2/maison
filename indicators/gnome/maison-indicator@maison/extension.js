// Maison's desktop indicator for GNOME Shell 45+: a panel icon with the pool's state and a menu; behaviour
// in docs/indicators.md, its rules in model.js. One WebSocket to the coordinator's /events; nothing polls.
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Soup from 'gi://Soup?version=3.0';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {PACKAGE_VERSION} from 'resource:///org/gnome/shell/misc/config.js';
import * as model from './model.js';

const decoder = new TextDecoder();
// For Maison's own checks: log what happens (never keys) to the shell's output.
const DEV = !!GLib.getenv('MAISON_INDICATOR_DEV');
const dev = (s) => DEV && console.log(`maison-indicator: ${s}`);
const encoder = new TextEncoder();

/** The indicator's folder. */
const home = () => GLib.getenv('MAISON_INDICATOR_HOME') ?? GLib.build_filenamev([GLib.get_user_config_dir(), 'maison-indicator']);

/** A file's text in the indicator's folder; it throws when there is none. */
const read = (name) => decoder.decode(GLib.file_get_contents(GLib.build_filenamev([home(), name]))[1]);

/** Which jobs notify (model.NOTIFY). */
function notifyChoice() {
    try {
        return model.notifyChoice(read('notifications'));
    } catch (e) {
        return model.notifyChoice();
    }
}

/** connection.json in the indicator's folder (written by `maison indicator setup`), or null. */
function readConnection() {
    try {
        const c = JSON.parse(read('connection.json'));
        const url = GLib.getenv('MAISON_URL') || c.url;
        return url ? {...c, url: url.replace(/\/+$/, ''), dir: home()} : null;
    } catch (e) {
        return null;
    }
}

const MaisonButton = GObject.registerClass(
class MaisonButton extends PanelMenu.Button {
    _init(ext) {
        super._init(0.0, 'Maison', false);
        this._ext = ext;
        this._icon = new St.Icon({gicon: this._gicon('unreachable'), style_class: 'system-status-icon'});
        this.add_child(this._icon);
        this._state = null;
        this._connected = false;
        this._attempt = 0;
        this._conn = null;
        this._session = new Soup.Session({timeout: 10});
        this._why = 'connecting…';
        this._rebuild();
        this._connect();
        if (DEV) this._devWatch();
    }

    /** Maison's icon in one of its states (model.iconState), which the top bar colours. */
    _gicon(state) {
        return Gio.icon_new_for_string(GLib.build_filenamev([this._ext.path, 'icons', `maison-${state}-symbolic.svg`]));
    }

    /** Dev mode: lines added to <indicator folder>/commands (state, cancel ID, mode M, notify C) run like the menu. */
    _devWatch() {
        const file = Gio.File.new_for_path(GLib.build_filenamev([home(), 'commands']));
        this._devDone = 0;
        try {
            this._devDone = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
        } catch (e) {}
        this._devMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._devMonitor.connect('changed', () => {
            let bytes;
            try {
                [, bytes] = file.load_contents(null);
            } catch (e) {
                return;
            }
            const text = decoder.decode(bytes.slice(this._devDone));
            const end = text.lastIndexOf('\n') + 1;
            if (end === 0) return;
            this._devDone += encoder.encode(text.slice(0, end)).length;
            for (const line of text.slice(0, end).split('\n')) {
                const [cmd, arg] = line.trim().split(/\s+/);
                if (cmd === 'state') dev(`menu:\n${this.menuText()}`);
                else if (cmd === 'cancel' && arg) this.cancel(arg);
                else if (cmd === 'mode' && arg) this.setMode(arg);
                else if (cmd === 'notify' && arg) this.setNotify(arg);
                else if (cmd === 'reconnect') this._reconnect();
            }
        });
    }

    _setConnected(on, why) {
        if (on !== this._connected || (why && why !== this._why)) dev(on ? `connected to ${this._c?.url}` : (why ?? this._why));
        this._connected = on;
        if (why) this._why = why;
        this._icon.gicon = this._gicon(model.iconState(this._state, on));
        this._rebuild();
    }

    _connect() {
        this._clearTimer('_retry');
        const c = readConnection();
        this._c = c;
        if (!c) {
            this._setConnected(false, 'Not connected. Run maison indicator on');
            return this._later();
        }
        if (c.coordinatorCa) {
            // The pinned CA: trust that one only.
            const caFile = GLib.build_filenamev([c.dir, 'ca.pem']);
            GLib.file_set_contents(caFile, c.coordinatorCa);
            this._session.tls_database = Gio.TlsFileDatabase.new(caFile);
        }
        const msg = Soup.Message.new('GET', model.eventsUrl(c.url, c.host));
        if (!msg) {
            this._setConnected(false, `Invalid address: ${c.url}`);
            return this._later();
        }
        if (c.key) msg.request_headers.append('Authorization', `Bearer ${c.key}`);
        this._session.websocket_connect_async(msg, null, [], GLib.PRIORITY_DEFAULT, null, (s, res) => {
            let conn;
            try {
                conn = s.websocket_connect_finish(res);
            } catch (e) {
                this._setConnected(false, "Can't reach the pool");
                return this._later();
            }
            this._conn = conn;
            this._attempt = 0;
            conn.max_incoming_payload_size = 4 * 1024 * 1024;
            conn.connect('message', (_c, type, bytes) => {
                if (type !== Soup.WebsocketDataType.TEXT) return;
                this._heard();
                let m;
                try {
                    m = JSON.parse(decoder.decode(bytes.toArray()));
                } catch (e) {
                    return;
                }
                this._onMessage(m);
            });
            conn.connect('closed', () => {
                if (this._conn !== conn) return;
                this._conn = null;
                this._setConnected(false, "Can't reach the pool");
                this._later();
            });
            this._heard();
        });
    }

    /** Any frame: the link is alive; silence for SILENCE_MS means it isn't. */
    _heard() {
        this._clearTimer('_silence');
        this._silence = GLib.timeout_add(GLib.PRIORITY_DEFAULT, model.SILENCE_MS, () => {
            this._silence = 0;
            const c = this._conn;
            this._conn = null;
            try {
                c?.close(Soup.WebsocketCloseCode.GOING_AWAY, null);
            } catch (e) {}
            this._setConnected(false, "Can't reach the pool");
            this._later();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Drop the link and connect again now (re-reading connection.json). */
    _reconnect() {
        const c = this._conn;
        this._conn = null;
        try {
            c?.close(Soup.WebsocketCloseCode.NORMAL, null);
        } catch (e) {}
        this._connect();
    }

    _later() {
        if (this._retry || this._destroyed) return;
        const ms = model.reconnectDelayMs(this._attempt++);
        this._retry = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._retry = 0;
            this._connect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer(name) {
        if (this[name]) GLib.source_remove(this[name]);
        this[name] = 0;
    }

    _onMessage(m) {
        if (m.type === 'hello') this._hello = m;
        else if (m.type === 'state') {
            this._state = m;
            dev(`state: ${model.summaryLine(m)}`);
            this._setConnected(true);
        } else if (m.type === 'finished') {
            const n = model.notification(m, this._c.url, notifyChoice());
            if (n) {
                dev(`notify: ${n.title}: ${n.body}`);
                this._notify(n);
            }
        }
    }

    _notify(n) {
        try {
            if (parseInt(PACKAGE_VERSION) >= 46) {
                // GNOME 46+: objects with properties; click opens the job.
                if (!this._source) {
                    this._source = new MessageTray.Source({title: 'Maison', icon: this._gicon('idle')});
                    this._source.connect('destroy', () => (this._source = null));
                    Main.messageTray.add(this._source);
                }
                const note = new MessageTray.Notification({source: this._source, title: n.title, body: n.body,
                    urgency: n.urgent ? MessageTray.Urgency.HIGH : MessageTray.Urgency.NORMAL});
                note.connect('activated', () => this._open(n.url));
                this._source.addNotification(note);
            } else {
                // GNOME 45.
                if (!this._source) {
                    this._source = new MessageTray.Source('Maison', '');
                    this._source.getIcon = () => this._gicon('idle');
                    this._source.connect('destroy', () => (this._source = null));
                    Main.messageTray.add(this._source);
                }
                const note = new MessageTray.Notification(this._source, n.title, n.body);
                note.connect('activated', () => this._open(n.url));
                this._source.showNotification(note);
            }
        } catch (e) {
            dev(`notification through Main.notify (${e})`);
            Main.notify(n.title, n.body);
        }
    }

    _open(url) {
        try {
            Gio.AppInfo.launch_default_for_uri(url, null);
        } catch (e) {
            logError(e, 'maison: open');
        }
    }

    /** POST to the coordinator; `done(ok, body)`. */
    _post(path, body, done) {
        const c = this._c;
        if (!c) return;
        const msg = Soup.Message.new('POST', `${c.url}${path}`);
        if (c.key) msg.request_headers.append('Authorization', `Bearer ${c.key}`);
        msg.set_request_body_from_bytes('application/json', new GLib.Bytes(encoder.encode(JSON.stringify(body ?? {}))));
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
            let text = '';
            try {
                text = decoder.decode(s.send_and_read_finish(res).toArray());
            } catch (e) {
                return done?.(false, {error: "Can't reach the pool"});
            }
            let j = {};
            try {
                j = JSON.parse(text);
            } catch (e) {}
            const ok = msg.get_status() >= 200 && msg.get_status() < 300;
            dev(`POST ${path} -> ${ok ? 'ok' : j.error ?? msg.get_status()}`);
            if (!ok) Main.notify('Maison', j.error ?? `HTTP ${msg.get_status()}`);
            done?.(ok, j);
        });
    }

    _openDashboard(path = '') {
        const c = this._c;
        if (!c) return;
        if (!c.key || path) return this._open(`${c.url}${path}`);
        // Signed in with a one-time link. maison opens it: every user of the computer sees what a browser is started with.
        if (!this._maison) return this._open(c.url);
        this._post('/api/signin-links', {}, (ok, j) => {
            if (!ok || !j.url) return this._open(c.url);
            const p = Gio.Subprocess.new([this._maison, 'indicator', 'open'], Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            p.communicate_utf8_async(j.url, null, (_, r) => {
                p.communicate_utf8_finish(r);
                if (!p.get_successful()) this._open(c.url);
            });
        });
    }

    /** This computer's own page, in the browser. Opened again, it goes back to the page it has open. */
    openSetup() {
        try {
            const p = Gio.Subprocess.new([this._maison, 'setup', '--browser'], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
            p.communicate_utf8_async(null, null, (_, r) => {
                const [, , said] = p.communicate_utf8_finish(r);
                dev(`setup ended: ${p.get_if_exited() ? p.get_exit_status() : 'stopped'}`);
                if (!p.get_successful() && !this._destroyed) Main.notify('Maison setup stopped', said.trim().split('\n').slice(-3).join('\n'));
            });
        } catch (e) {
            Main.notify('Maison setup stopped', e.message);
        }
    }

    /** The menu as text (for checks: Main.panel.statusArea[uuid].menuText()). */
    menuText() {
        const s = this._state;
        if (!this._connected || !s) return `[unreachable] ${this._why}`;
        const own = model.ownWorker(s, this._c?.machine);
        const {jobs, more} = model.menuJobs(s);
        return [`[${model.iconState(s, true)}] ${model.summaryLine(s)}`, ...s.workers.map((w) => `  ${model.workerLine(w)}`),
            ...jobs.map((j) => `  ${model.jobLine(j, Date.now())}`), ...(more ? [`  ${more} more on the dashboard`] : []),
            ...(model.modelsLine(s) ? [`  ${model.modelsLine(s)}`] : []),
            ...(own ? [`  This machine (${own.id}): ${own.mode}`] : []), `  Notifications: ${notifyChoice()}`].join('\n');
    }

    /** The menu's actions, callable for checks. */
    cancel(id) {
        this._post(`/api/jobs/${encodeURIComponent(id)}/cancel`, {});
    }

    setMode(mode) {
        const own = model.ownWorker(this._state, this._c?.machine);
        if (own) this._post(`/api/machines/${encodeURIComponent(own.id)}/mode`, {mode});
        else dev(`mode: no worker ${this._c?.machine} in the pool`);
    }

    /** Which jobs notify, for this user on this computer. */
    setNotify(choice) {
        try {
            GLib.file_set_contents(GLib.build_filenamev([home(), 'notifications']), choice);
        } catch (e) {
            Main.notify('Maison', `The choice of notifications wasn't saved: ${e.message}`);
        }
        this._stale = true;
        this._soon();
    }

    /** A list that scrolls when it's taller than the screen leaves room for: a menu of GNOME's own doesn't. */
    _list() {
        const around = new PopupMenu.PopupMenuSection();
        const list = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC});
        if (scroll.add_actor) scroll.add_actor(list.actor);
        else scroll.add_child(list.actor);
        around.actor.add_child(scroll);
        this.menu.addMenuItem(around);
        // Its items close the menu, and only one of them is open at a time.
        list._setParent(this.menu);
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        // The rows above and below it take about 260 pixels.
        const height = area.height / St.ThemeContext.get_for_stage(global.stage).scale_factor;
        scroll.style = `max-height: ${Math.max(200, Math.round(height - 260))}px;`;
        // Someone who has scrolled stays where they were when the menu is drawn again.
        const at = this._scrolled;
        const adjustment = scroll.vadjustment;
        if (at) {
            const id = adjustment.connect('changed', () => {
                if (adjustment.upper <= adjustment.page_size) return;
                adjustment.disconnect(id);
                adjustment.value = at;
            });
        }
        this._scroll = scroll;
        return list;
    }

    _rebuild() {
        // A job someone has opened in the menu stays open: what changed meanwhile is shown once it's closed.
        if (this.menu.isOpen && this._opened?.isOpen) {
            this._stale = true;
            return;
        }
        this._stale = false;
        this._opened = null;
        this._scrolled = this.menu.isOpen && this._scroll ? this._scroll.vadjustment.value : 0;
        this._scroll = null;
        this.menu.removeAll();
        const s = this._state;
        const now = Date.now();
        const head = new PopupMenu.PopupMenuItem(this._connected && s ? model.summaryLine(s) : this._why, {reactive: false});
        this.menu.addMenuItem(head);
        if (!this._connected || !s) {
            this._tail();
            return;
        }
        const list = this._list();
        list.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Machines'));
        for (const w of s.workers)
            list.addMenuItem(new PopupMenu.PopupMenuItem(model.workerLine(w), {reactive: false}));
        const {jobs, more} = model.menuJobs(s);
        if (jobs.length) list.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Jobs'));
        for (const j of jobs) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(model.jobLine(j, now));
            sub.menu.addAction('Open on the dashboard', () => this._openDashboard(`/jobs/${encodeURIComponent(j.id)}`));
            sub.menu.addAction(`Copy “maison logs ${j.id}”`, () =>
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, `maison logs ${j.id}`));
            if (model.cancellable(j))
                sub.menu.addAction('Cancel', () => this.cancel(j.id));
            this._watch(sub.menu);
            list.addMenuItem(sub);
        }
        if (more) this.menu.addAction(`${more} more on the dashboard`, () => this._openDashboard());
        const models = model.modelsLine(s);
        const own = model.ownWorker(s, this._c?.machine);
        if (models || own) this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        if (models) this.menu.addMenuItem(new PopupMenu.PopupMenuItem(models, {reactive: false}));
        if (own) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(`This machine (${own.id}): ${model.MODES.find(([m]) => m === own.mode)[1]}`);
            const page = model.modePage(own);
            if (page) sub.menu.addAction('Change on the dashboard', () => this._openDashboard(page));
            else this._choices(sub.menu, model.MODES, own.mode, (mode) => this.setMode(mode));
            this._watch(sub.menu);
            this.menu.addMenuItem(sub);
        }
        this._tail();
    }

    /** One item for each choice, with the current one checked. */
    _choices(menu, all, current, pick) {
        for (const [value, label] of all) {
            const item = new PopupMenu.PopupMenuItem(label);
            item.setOrnament(value === current ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => pick(value));
            menu.addMenuItem(item);
        }
    }

    _watch(sub) {
        sub.connect('open-state-changed', (_, open) => {
            if (open) this._opened = sub;
            else if (this._stale) this._soon();
        });
    }

    /** Rebuilds after the click that closed a part of the menu has been dealt with. */
    _soon() {
        this._clearTimer('_redraw');
        this._redraw = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._redraw = 0;
            if (this._stale) this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _tail() {
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Open dashboard', () => this._openDashboard());
        this._maison = GLib.find_program_in_path('maison');
        if (this._maison) this.menu.addAction('Setup for this computer', () => this.openSetup());
        const choice = notifyChoice();
        const sub = new PopupMenu.PopupSubMenuMenuItem(`Notifications: ${model.NOTIFY.find(([c]) => c === choice)[1]}`);
        this._choices(sub.menu, model.NOTIFY, choice, (c) => this.setNotify(c));
        this._watch(sub.menu);
        this.menu.addMenuItem(sub);
        if (!this._connected) this.menu.addAction('Reconnect now', () => this._reconnect());
    }

    destroy() {
        this._destroyed = true;
        this._devMonitor?.cancel();
        this._clearTimer('_retry');
        this._clearTimer('_silence');
        this._clearTimer('_redraw');
        const c = this._conn;
        this._conn = null;
        try {
            c?.close(Soup.WebsocketCloseCode.NORMAL, null);
        } catch (e) {}
        this._session.abort();
        this._source?.destroy();
        super.destroy();
    }
});

export default class MaisonIndicator extends Extension {
    enable() {
        this._button = new MaisonButton(this);
        Main.panel.addToStatusArea(this.uuid, this._button);
    }

    disable() {
        this._button?.destroy();
        this._button = null;
    }
}

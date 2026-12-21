(function () {
  "use strict";

  /*
   * Chat Hider - a plugin for Kettu (also fits other Vendetta-style loaders).
   * Hides the DMs, group DMs and server channels you pick, and new chats if you
   * want. An optional PIN guards them. Local to this phone.
   *
   * Keep "(function" as the very first characters of this file: Kettu runs it
   * as "return <file>", so a comment or blank line above it breaks loading.
   */

  var VERSION = "1.3";
  var metro = vendetta.metro;
  var common = metro.common;
  var storage = vendetta.plugin.storage;
  var logger = vendetta.logger;

  var hidden = new Set(); // channel ids, loaded from storage
  var newSince = 0; // when "Hide new and reopened chats" was turned on; 0 = off
  var known = new Set(); // DMs that may show up while that switch is on
  var caught = new Set(); // DMs that turned up since, from someone else
  var oldRule = false; // settings from version 1.1 that still need converting
  var revealed = false; // true while hidden chats are temporarily shown
  var unlocked = false; // true after the PIN was entered, until you re-hide
  var stores = {};
  var cleanups = [];
  var listeners = new Set(); // settings page re-renderers
  var bypass = false; // true while the plugin itself reads a full list
  var lastLists = {}; // keeps filtered arrays identical between calls
  var status = {}; // what was found on this Discord version
  var seen = { dmList: 0, bubbles: 0, channelList: 0, search: 0, menu: 0 }; // how often each hook ran
  var viewChannel; // Discord's "can see this channel" permission bit

  // ---------------------------------------------------------------- helpers

  // One failing part must never take the rest of the plugin down with it.
  function attempt(label, fn) {
    try {
      return fn();
    } catch (e) {
      logger.error("Chat Hider: " + label + " failed", e);
      return undefined;
    }
  }

  function findStore(name) {
    return attempt("finding " + name, function () {
      return metro.findByStoreName(name);
    });
  }

  function patchAfter(target, method, callback) {
    if (!target || typeof target[method] !== "function") return false;
    return !!attempt("patching " + method, function () {
      cleanups.push(vendetta.patcher.after(method, target, callback));
      return true;
    });
  }

  function icon(name) {
    return attempt("icon " + name, function () {
      return vendetta.ui.assets.getAssetIDByName(name);
    });
  }

  function toast(text, iconName) {
    attempt("toast", function () {
      vendetta.ui.toasts.showToast(text, icon(iconName));
    });
  }

  function getChannel(id) {
    if (!id || !stores.channel) return undefined;
    return stores.channel.getChannel(id);
  }

  function notify() {
    listeners.forEach(function (listener) {
      listener();
    });
  }

  // ------------------------------------------------------ what counts as hidden

  // Discord ids contain their creation time, so no lookup is needed.
  function isAfterSwitch(id) {
    return Number(id) / 4194304 + 1420070400000 > newSince;
  }

  // Is this DM new, or was it closed and has come back? A DM that is merely
  // unknown but silent is left alone: Discord may just have loaded it late.
  function isUninvited(id) {
    if (!newSince || known.has(id)) return false;
    if (caught.has(id) || isAfterSwitch(id)) return true;
    if (oldRule) return false;
    var channel = getChannel(id);
    if (channel && isAfterSwitch(channel.lastMessageId)) return true;
    var reads = stores.readState;
    return !!reads && typeof reads.lastMessageId === "function" && isAfterSwitch(reads.lastMessageId(id));
  }

  function isDm(channel) {
    return !!channel && !channel.guild_id && (channel.type === 1 || channel.type === 3);
  }

  // Marked = belongs to the hidden chats, whether or not they are shown now.
  function isMarked(id) {
    return !!id && (hidden.has(id) || (!!newSince && isDm(getChannel(id)) && isUninvited(id)));
  }

  function isHidden(id) {
    return !revealed && isMarked(id);
  }

  // Every DM Discord knows about, without this plugin's own filtering.
  function allDmIds() {
    var ids = [];
    bypass = true;
    try {
      var store = stores.channel;
      if (store && typeof store.getMutablePrivateChannels === "function") {
        ids = Object.keys(store.getMutablePrivateChannels());
      } else if (store && typeof store.getSortedPrivateChannels === "function") {
        ids = store.getSortedPrivateChannels().map(idOf);
      }
      if (stores.dmSort && typeof stores.dmSort.getPrivateChannelIds === "function") {
        ids = ids.concat(stores.dmSort.getPrivateChannelIds());
      }
      return Array.from(new Set(ids));
    } finally {
      bypass = false;
    }
  }

  function markedIds() {
    var fresh = !newSince ? [] : attempt("listing new chats", allDmIds) || [];
    return Array.from(
      new Set(
        Array.from(hidden).concat(
          fresh.filter(function (id) {
            return isMarked(id);
          })
        )
      )
    );
  }

  // ----------------------------------------------------------- DM list hook

  function idOf(item) {
    if (typeof item === "string") return item;
    if (!item) return undefined;
    return item.channelId || item.id;
  }

  function sameItems(a, b) {
    return (
      a.length === b.length &&
      a.every(function (item, i) {
        return item === b[i];
      })
    );
  }

  // Works on ["id", ...], [{ channelId }, ...] and nested lists of either.
  // Returns the same array while its contents are the same, because Discord
  // re-renders a list whenever it is handed a new array.
  function filterList(slot, list) {
    if (!Array.isArray(list) || revealed || bypass || (!hidden.size && !newSince)) return list;

    var changed = false;
    var out = [];
    list.forEach(function (item, i) {
      if (Array.isArray(item)) {
        var inner = filterList(slot + "." + i, item);
        if (inner !== item) changed = true;
        out.push(inner);
      } else if (hidden.has(idOf(item)) || isUninvited(idOf(item))) {
        changed = true;
      } else {
        out.push(item);
      }
    });

    if (!changed) return list;
    if (lastLists[slot] && sameItems(lastLists[slot], out)) return lastLists[slot];
    lastLists[slot] = out;
    return out;
  }

  function hookList(store, method, counter) {
    return patchAfter(store, method, function (args, ret) {
      seen[counter]++;
      return filterList(method, ret);
    });
  }

  function patchDmList() {
    var ids = hookList(stores.dmSort, "getPrivateChannelIds", "dmList");
    var sorted = hookList(stores.dmSort, "getSortedChannels", "dmList");
    // Only a fallback: some versions could build the list from here instead.
    var fallback = !ids && !sorted && hookList(stores.channel, "getSortedPrivateChannels", "dmList");
    status.dmList = ids || sorted || fallback;

    // Unread DM bubbles next to the server list.
    status.bubbles = hookList(stores.dmUnread, "getUnreadPrivateChannelIds", "bubbles");
  }

  // ------------------------------------------------- server channel list hook

  function patchChannelList() {
    // Discord leaves out channels you have no permission to view, so a hidden
    // channel (or one inside a hidden category) is reported as not viewable.
    status.channelList = patchAfter(stores.permission, "can", function (args, canView) {
      if (args[0] !== viewChannel) return canView;
      seen.channelList++;
      if (!canView || revealed || !hidden.size) return canView;
      var channel = args[1];
      if (!channel || !channel.guild_id) return canView;
      return hidden.has(channel.id) || hidden.has(channel.parent_id) ? false : canView;
    });
  }

  // ----------------------------------------------------------- unread badges

  function patchBadges() {
    // The chat that is open right now keeps its real state, otherwise Discord
    // would not mark it as read while you are looking at it.
    function shouldMask(id) {
      if (!isHidden(id)) return false;
      return !(stores.selected && stores.selected.getChannelId() === id);
    }
    [
      ["getMentionCount", 0],
      ["getUnreadCount", 0],
      ["hasUnread", false],
      ["hasUnreadOrMentions", false],
    ].forEach(function (entry) {
      patchAfter(stores.readState, entry[0], function (args, ret) {
        return shouldMask(args[0]) ? entry[1] : ret;
      });
    });
  }

  // --------------------------------------------------------- message search

  // Discord's servers do the searching, so this drops unwanted messages from
  // the answer before the app sees it. It cannot change anyone else's search.

  function getMe() {
    var me = stores.user && stores.user.getCurrentUser && stores.user.getCurrentUser();
    return me && me.id ? me : undefined;
  }

  function isAboutMe(message, me) {
    function isMe(user) {
      return !!user && user.id === me.id;
    }
    if (isMe(message.author) || (message.mentions || []).some(isMe)) return true;
    if (message.referenced_message && isMe(message.referenced_message.author)) return true;
    if (!me.username || !message.content) return false;
    // The username as a word of its own, so "sam" does not match "same".
    var name = me.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(^|[^a-z0-9_.])" + name + "(?![a-z0-9_])", "i").test(message.content);
  }

  function isInHiddenChat(message) {
    if (revealed) return false;
    var channel = getChannel(message.channel_id);
    return isMarked(message.channel_id) || (!!channel && hidden.has(channel.parent_id));
  }

  // Everyone a search is limited to with "from:" or "mentions:".
  function askedFor(query, field) {
    if (typeof query === "string") {
      return (query.match(new RegExp("(^|[?&])" + field + "=[0-9]+", "g")) || []).map(function (part) {
        return part.split("=")[1];
      });
    }
    return [].concat((query && query[field]) || []).map(String);
  }

  function isOnlyAboutMe(query, me) {
    return ["author_id", "mentions"].some(function (field) {
      var people = askedFor(query, field);
      return (
        people.length > 0 &&
        people.every(function (id) {
          return id === me.id;
        })
      );
    });
  }

  function filterResults(results, query) {
    if (!results || !Array.isArray(results.messages)) return results;
    var me = storage.hideMySearch ? getMe() : undefined;
    if (me && isOnlyAboutMe(query, me)) {
      return Object.assign({}, results, {
        messages: [],
        channels: [],
        threads: [],
        members: [],
        cursor: {},
        total_results: 0,
      });
    }

    var kept = results.messages.filter(function (group) {
      return ![].concat(group).some(function (message) {
        return !!message && ((!!me && isAboutMe(message, me)) || isInHiddenChat(message));
      });
    });
    var removed = results.messages.length - kept.length;
    if (!removed) return results;
    var out = Object.assign({}, results, { messages: kept });
    if (typeof out.total_results === "number") {
      out.total_results = Math.max(kept.length, out.total_results - removed);
    }
    return out;
  }

  function filterSearch(response, request) {
    var body = response && response.body;
    if (!body || (!storage.hideMySearch && (revealed || (!hidden.size && !newSince)))) return response;

    var out;
    if (body.tabs) {
      // The Friends/Messages tab and newer server search: one result per tab.
      var asked = (request.body && request.body.tabs) || {};
      var tabs = {};
      Object.keys(body.tabs).forEach(function (name) {
        tabs[name] = filterResults(body.tabs[name], asked[name]);
      });
      out = Object.assign({}, body, { tabs: tabs });
    } else {
      out = filterResults(body, request.query || request.url);
    }
    return Object.assign({}, response, { body: out });
  }

  function patchSearch() {
    var module = metro.findByProps("HTTP", "get", "post") || metro.findByProps("getAPIBaseURL", "get", "post");
    var http = module && (module.HTTP || module);
    var hooked = ["get", "post"].map(function (method) {
      return patchAfter(http, method, function (args, ret) {
        var request = typeof args[0] === "string" ? { url: args[0] } : args[0];
        var url = request && request.url;
        if (typeof url !== "string" || !/\/messages\/search(\/tabs)?(\?|$)/.test(url)) return ret;
        if (!ret || typeof ret.then !== "function") return ret;
        seen.search++;
        return ret.then(function (response) {
          return (
            attempt("filtering search results", function () {
              return filterSearch(response, request);
            }) || response
          );
        });
      });
    });
    status.search = hooked[0] && hooked[1];
  }

  // ---------------------------------------------------------- hide / unhide

  // Makes Discord rebuild the lists that contain the given chats.
  function refresh(ids) {
    [stores.dmSort, stores.dmUnread, stores.readState, stores.permission].forEach(function (store) {
      if (store && typeof store.emitChange === "function") {
        attempt("refreshing a list", function () {
          store.emitChange();
        });
      }
    });

    var channels = ids.map(getChannel).filter(function (channel) {
      return channel && channel.guild_id;
    });
    if (channels.length) {
      // Local event only: "these channels changed, rebuild their server's list".
      attempt("refreshing channels", function () {
        var result = common.FluxDispatcher.dispatch({ type: "CHANNEL_UPDATES", channels: channels });
        if (result && typeof result.catch === "function") {
          result.catch(function (e) {
            logger.error("Chat Hider: refreshing channels failed", e);
          });
        }
      });
    }

    notify();
  }

  function save() {
    storage.hidden = Array.from(hidden);
    storage[oldRule ? "allowed" : "known"] = Array.from(known);
  }

  function setHidden(id, hide) {
    if (!id) return;
    if (hide) {
      hidden.add(id);
    } else {
      hidden.delete(id);
      caught.delete(id);
      if (newSince) known.add(id);
    }
    save();
    refresh([id]);
    if (hide && revealed) toast("Chat will hide when you turn off Show hidden chats", "EyeSlashIcon");
    else if (hide) toast("Chat hidden. Use /hiddenchats to see it", "EyeSlashIcon");
    else toast("Chat is visible again", "EyeIcon");
  }

  // Hiding again always locks again. Callers check the PIN before showing.
  function setRevealed(value) {
    unlocked = value;
    if (revealed === value) return notify();
    revealed = value;
    refresh(Array.from(hidden));
  }

  function showHidden() {
    requirePin(function () {
      setRevealed(true);
      toast("Showing hidden chats", "EyeIcon");
    });
  }

  function autoRehide() {
    return !!storage.pin || storage.autoRehide !== false;
  }

  // ------------------------------------------------- new and reopened chats

  // While on, only the DMs that were open at that moment may show up. New ones
  // and closed ones that come back stay hidden until you unhide them.
  function setHideNew(on) {
    if (on) {
      newSince = Date.now();
      known = new Set(allDmIds());
    } else {
      // What was hidden so far stays hidden, only later chats show up again.
      markedIds().forEach(function (id) {
        hidden.add(id);
      });
      newSince = 0;
      known.clear();
    }
    caught.clear();
    storage.newSince = newSince;
    save();
    refresh([]);
  }

  // Version 1.1 only knew new chats, not which ones were open. Keep hiding what
  // it hid, then start over with a list of the DMs that are open now.
  function upgrade() {
    if (!oldRule || !allDmIds().length) return;
    setHideNew(false);
    oldRule = false;
    delete storage.allowed;
    setHideNew(true);
  }

  // A chat you start yourself should not vanish. Opening one goes through these
  // actions first, so remember who it is for and let that chat through.
  function watchChats() {
    var started = {}; // people you just opened a chat with, and when
    var arrived = {}; // chats that just turned up, and when

    function keyOf(people) {
      return []
        .concat(people || [])
        .map(function (person) {
          return person && typeof person === "object" ? person.id : person;
        })
        .sort()
        .join();
    }

    var actions = metro.findByProps("openPrivateChannel");
    ["openPrivateChannel", "ensurePrivateChannel", "getOrEnsurePrivateChannel", "createPrivateChannel"].forEach(
      function (method) {
        patchAfter(actions, method, function (args, ret) {
          attempt("noting a chat you started", function () {
            var target = args[0];
            var people = target && target.recipientIds ? target.recipientIds : target;
            var list = [].concat(people || []);
            // Opening a DM that already exists must not unhide it.
            if (list.length === 1 && stores.channel.getDMFromUserId(list[0])) return;
            started[keyOf(list)] = Date.now();
          });
          return ret;
        });
      }
    );

    function letIn(id) {
      caught.delete(id);
      known.add(id);
      save();
      refresh([]);
    }

    function listen(type, callback) {
      function handler(event) {
        attempt("handling " + type, function () {
          callback(event || {});
        });
      }
      common.FluxDispatcher.subscribe(type, handler);
      cleanups.push(function () {
        common.FluxDispatcher.unsubscribe(type, handler);
      });
    }

    // Sent for a brand-new DM and for a closed one that comes back.
    listen("CHANNEL_CREATE", function (event) {
      var channel = event.channel;
      if (!newSince || !isDm(channel) || known.has(channel.id)) return;
      var key = keyOf(channel.recipients || channel.rawRecipients);
      var mine = Date.now() - (started[key] || 0) < 60000;
      delete started[key];
      if (stores.selected && stores.selected.getChannelId() === channel.id) mine = true;
      if (mine) return letIn(channel.id);
      arrived[channel.id] = Date.now();
      caught.add(channel.id);
      refresh([]);
    });

    // Discord jumps straight into a chat you start, so a chat that is opened the
    // instant it turns up is yours too.
    listen("CHANNEL_SELECT", function (event) {
      var id = event.channelId;
      if (id && caught.has(id) && Date.now() - (arrived[id] || 0) < 1000) letIn(id);
    });

    // Closing a DM means it has to stay away from then on.
    listen("CHANNEL_DELETE", function (event) {
      var id = event.channel && event.channel.id;
      caught.delete(id);
      if (newSince && known.delete(id)) save();
    });

    listen("CONNECTION_OPEN", upgrade);
  }

  // -------------------------------------------------------------------- PIN

  // The PIN is stored salted and hashed, not as typed. A short PIN can still be
  // guessed by a computer, so this keeps people out of the app, nothing more.
  function sha256(text) {
    var K = sha256.K;
    if (!K) {
      K = sha256.K = [];
      sha256.H = [];
      for (var n = 2; K.length < 64; n++) {
        var prime = true;
        for (var d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
        if (!prime) continue;
        if (sha256.H.length < 8) sha256.H.push(((Math.sqrt(n) % 1) * 4294967296) | 0);
        K.push(((Math.cbrt(n) % 1) * 4294967296) | 0);
      }
    }
    var H = sha256.H.slice();
    var length = text.length;
    var words = [];
    for (var i = 0; i < length; i++) words[i >> 2] |= (text.charCodeAt(i) & 255) << (24 - (i % 4) * 8);
    words[length >> 2] |= 128 << (24 - (length % 4) * 8);
    var total = (((length + 8) >> 6) + 1) * 16;
    words[total - 1] = length * 8;

    function rotate(x, by) {
      return (x >>> by) | (x << (32 - by));
    }
    for (var block = 0; block < total; block += 16) {
      var w = [];
      var a = H.slice();
      for (var t = 0; t < 64; t++) {
        if (t < 16) w[t] = words[block + t] | 0;
        else {
          var x = w[t - 15];
          var y = w[t - 2];
          var s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
          var s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
          w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
        }
        var e1 = rotate(a[4], 6) ^ rotate(a[4], 11) ^ rotate(a[4], 25);
        var t1 = (a[7] + e1 + ((a[4] & a[5]) ^ (~a[4] & a[6])) + K[t] + w[t]) | 0;
        var e0 = rotate(a[0], 2) ^ rotate(a[0], 13) ^ rotate(a[0], 22);
        var t2 = (e0 + ((a[0] & a[1]) ^ (a[0] & a[2]) ^ (a[1] & a[2]))) | 0;
        a = [(t1 + t2) | 0, a[0], a[1], a[2], (a[3] + t1) | 0, a[4], a[5], a[6]];
      }
      for (var j = 0; j < 8; j++) H[j] = (H[j] + a[j]) | 0;
    }
    return H.map(function (h) {
      return ("0000000" + (h >>> 0).toString(16)).slice(-8);
    }).join("");
  }

  function hashPin(pin, salt) {
    var out = salt + pin;
    for (var i = 0; i < 200; i++) out = sha256(salt + out);
    return out;
  }

  function isLocked() {
    return !!storage.pin && !unlocked;
  }

  // Returns an error message, or nothing when the PIN is right.
  function checkPin(pin) {
    var wait = (storage.pinWaitUntil || 0) - Date.now();
    if (wait > 0 && wait <= 60000) return "Too many tries. Wait " + Math.ceil(wait / 1000) + " seconds.";

    if (hashPin(pin, storage.pin.salt) === storage.pin.hash) {
      storage.pinFails = 0;
      storage.pinWaitUntil = 0;
      return undefined;
    }
    var fails = (storage.pinFails || 0) + 1;
    if (fails >= 5) {
      storage.pinFails = 0;
      storage.pinWaitUntil = Date.now() + 60000;
      return "Too many tries. Wait 60 seconds.";
    }
    storage.pinFails = fails;
    return "Wrong PIN. " + (5 - fails) + (fails === 4 ? " try left." : " tries left.");
  }

  function savePin(pin) {
    if (isLocked()) return; // the box was left open and the chats re-locked
    var salt = sha256(String(Math.random()) + Date.now() + Math.random());
    storage.pin = { salt: salt, hash: hashPin(pin, salt) };
    unlocked = true;
    notify();
    toast("PIN set", "LockIcon");
  }

  function removePin() {
    delete storage.pin;
    notify();
    toast("PIN removed", "LockIcon");
  }

  // Finds a Discord component, asking Kettu for it if it is not where expected.
  function component(name) {
    return attempt("finding " + name, function () {
      var design = metro.findByProps("TableRow", "TableRowGroup");
      if (design && design[name]) return design[name];
      var kettu = typeof window !== "undefined" ? window.bunny : undefined;
      if (kettu) {
        var lazy = kettu.metro.common.components[name];
        var resolve = lazy && kettu.utils.lazy.getProxyFactory(lazy);
        var real = resolve ? resolve() : lazy;
        if (real) return real;
      }
      var found = metro.findByProps(name);
      return found && found[name];
    });
  }

  function pinParts() {
    var alerts = metro.findByProps("openAlert", "dismissAlert");
    var parts = { alerts: alerts };
    var complete = !!alerts;
    ["AlertModal", "AlertActionButton", "Button", "Stack", "TextInput"].forEach(function (name) {
      parts[name] = component(name);
      if (!parts[name]) complete = false;
    });
    return complete ? parts : undefined;
  }

  // mode "check" asks for the PIN, mode "create" asks for a new one twice.
  function PinBox(props) {
    var React = common.React;
    var h = React.createElement;
    var parts = props.parts;
    var creating = props.mode === "create";
    var value = React.useState("");
    var error = React.useState("");
    var first = React.useState("");
    var ready = value[0].length >= 4;

    function submit() {
      var pin = value[0];
      if (!ready) return;
      value[1]("");
      if (!creating) {
        var problem = checkPin(pin);
        if (problem) return error[1](problem);
      } else if (!first[0]) {
        return first[1](pin);
      } else if (first[0] !== pin) {
        first[1]("");
        return error[1]("Those did not match. Choose a PIN again.");
      }
      parts.alerts.dismissAlert("chat-hider-pin");
      props.done(pin);
    }

    var title = creating ? (first[0] ? "Enter it again" : "Choose a PIN") : "Enter PIN";
    var button = creating ? (first[0] ? "Save PIN" : "Next") : "Unlock";
    return h(parts.AlertModal, {
      title: title,
      content: creating ? "Use 4 to 8 digits." : "Your hidden chats are locked.",
      extraContent: h(parts.TextInput, {
        autoFocus: true,
        secureTextEntry: true,
        keyboardType: "number-pad",
        value: value[0],
        onChange: function (input) {
          var text = typeof input === "string" ? input : (input && (input.text || (input.nativeEvent || {}).text)) || "";
          value[1](text.replace(/[^0-9]/g, "").slice(0, 8));
          if (error[0]) error[1]("");
        },
        onSubmitEditing: submit,
        state: error[0] ? "error" : undefined,
        errorMessage: error[0] || undefined,
      }),
      actions: h(
        parts.Stack,
        null,
        // A plain button, because an alert button would close the box at once.
        h(parts.Button, { text: button, variant: "primary", disabled: !ready, onPress: submit }),
        h(parts.AlertActionButton, { text: "Cancel", variant: "secondary" })
      ),
    });
  }

  function openPinBox(mode, done) {
    var parts = pinParts();
    if (!parts) return toast("The PIN box is not available on this Discord version", "LockIcon");
    parts.alerts.openAlert(
      "chat-hider-pin",
      common.React.createElement(PinBox, { mode: mode, done: done, parts: parts })
    );
  }

  function requirePin(then) {
    if (isLocked()) openPinBox("check", then);
    else then();
  }

  function unhide(id) {
    requirePin(function () {
      setHidden(id, false);
    });
  }

  // --------------------------------------------------------- slash commands

  function addCommands() {
    function register(name, description, run) {
      attempt("adding /" + name, function () {
        cleanups.push(
          vendetta.commands.registerCommand({
            name: name,
            description: description,
            options: [],
            execute: function (args, ctx) {
              attempt("/" + name, function () {
                run(ctx);
              });
            },
          })
        );
        status.commands = true;
      });
    }

    register("hidechat", "Hide this chat, or unhide it if it is already hidden", function (ctx) {
      var id = ctx && ctx.channel && ctx.channel.id;
      if (!id) return;
      if (isMarked(id)) unhide(id);
      else setHidden(id, true);
    });

    register("hidenewchats", "Turn hiding of new and reopened chats on or off", function () {
      if (!newSince) {
        setHideNew(true);
        return toast("New and reopened chats will stay hidden", "EyeSlashIcon");
      }
      requirePin(function () {
        setHideNew(false);
        toast("New and reopened chats will show up again", "EyeIcon");
      });
    });

    register("hiddenchats", "Show or re-hide all your hidden chats", function () {
      if (!revealed) return showHidden();
      setRevealed(false);
      toast("Hidden chats are hidden again", "EyeSlashIcon");
    });
  }

  // --------------------------------------------------------- long-press menu

  function findSheetModule() {
    var byName = attempt("finding the menu by name", function () {
      return metro.findByName("ChannelLongPressActionSheet", false);
    });
    if (byName && typeof byName.default === "function") return byName;

    var loader = typeof window !== "undefined" ? window.bunny : undefined;
    var byPath = attempt("finding the menu by path", function () {
      return loader.metro.findByFilePath("modules/channel/native/ChannelLongPressActionSheet.tsx", false);
    });
    return byPath && typeof byPath.default === "function" ? byPath : undefined;
  }

  function patchMenu() {
    var React = common.React;
    var sheet = findSheetModule();
    var rowModule = metro.findByProps("ActionSheetRow");
    var Row = rowModule && rowModule.ActionSheetRow;
    var Group = Row && (Row.Group || rowModule.ActionSheetRowGroup);
    var Icon = Row && (Row.Icon || rowModule.ActionSheetRowIcon);
    var sheets = metro.findByProps("openLazy", "hideActionSheet");
    status.menu = false;
    if (!sheet || !Row || !Group) return;

    function buildRow(channel) {
      var isOn = isMarked(channel.id);
      return React.createElement(
        Group,
        { key: "chat-hider" },
        React.createElement(Row, {
          label: isOn ? "Unhide Chat" : "Hide Chat",
          icon: Icon ? React.createElement(Icon, { source: icon(isOn ? "EyeIcon" : "EyeSlashIcon") }) : undefined,
          onPress: function () {
            attempt("closing the menu", function () {
              sheets.hideActionSheet();
            });
            if (isOn) unhide(channel.id);
            else setHidden(channel.id, true);
          },
        })
      );
    }

    // The menu is an array of groups whose children are rows with a label.
    function isGroup(node) {
      var rows = node && node.props && node.props.children;
      return [].concat(rows).some(function (row) {
        return !!(row && row.props && row.props.label);
      });
    }

    function isGroupList(node) {
      return Array.isArray(node) && node.some(isGroup);
    }

    function addRow(tree, channel) {
      var groups = vendetta.utils.findInReactTree(tree, isGroupList);
      if (!groups) return;
      // Discord may hand back the same array twice, so replace, never stack.
      var at = groups.findIndex(function (group) {
        return !!group && group.key === "chat-hider";
      });
      if (at === -1) groups.splice(groups.findIndex(isGroup), 0, buildRow(channel));
      else groups[at] = buildRow(channel);
      seen.menu++;
    }

    // One wrapper per original component, so React keeps the menu mounted.
    var wrappers = new WeakMap();
    function wrap(Original) {
      if (!wrappers.has(Original)) {
        wrappers.set(Original, function ChatHiderMenu(props) {
          var tree = Original(props);
          attempt("adding the menu row", function () {
            var channel = props.channel || getChannel(props.channelId);
            if (channel) addRow(tree, channel);
          });
          return tree;
        });
      }
      return wrappers.get(Original);
    }

    status.menu = patchAfter(sheet, "default", function (args, ret) {
      var type = ret && ret.type;
      if (typeof type !== "function" || (type.prototype && type.prototype.isReactComponent)) return ret;
      if (!ret.props || !(ret.props.channel || ret.props.channelId)) return ret;
      return React.createElement(wrap(type), Object.assign({}, ret.props, { key: ret.key }));
    });
  }

  // ---------------------------------------------------------- settings page

  function describe(id) {
    var channel = getChannel(id);
    if (!channel) return { name: "Chat " + id, kind: "Not loaded yet" };

    var origin = hidden.has(id) || !isUninvited(id) ? "" : isAfterSwitch(id) ? "New " : "Reopened ";

    if (channel.guild_id) {
      var guild = stores.guild && stores.guild.getGuild(channel.guild_id);
      return { name: channel.name || id, kind: guild ? guild.name : "Server channel" };
    }

    var people = (channel.recipients || [])
      .map(function (userId) {
        var user = stores.user && stores.user.getUser(userId);
        return user && (user.globalName || user.username);
      })
      .filter(Boolean)
      .join(", ");
    return {
      name: channel.name || people || "Chat " + id,
      kind: origin + (channel.type === 3 ? "Group DM" : origin ? "direct message" : "Direct message"),
    };
  }

  function statusText(found, runs) {
    if (!found) return "Not found on this Discord version";
    return runs ? "Working" : "Ready, not used yet";
  }

  function Settings() {
    var React = common.React;
    var h = React.createElement;
    var SwitchRow = component("TableSwitchRow");
    var RowGroup = component("TableRowGroup");
    var Stack = component("Stack");
    var Row = component("TableRow");
    var ScrollView = common.ReactNative.ScrollView;

    var update = React.useReducer(function (n) {
      return n + 1;
    }, 0)[1];
    React.useEffect(function () {
      listeners.add(update);
      return function () {
        listeners.delete(update);
        // Leaving this page locks it again, unless the chats are shown anyway.
        if (!revealed) unlocked = false;
      };
    }, []);

    var statusGroup = h(
      RowGroup,
      { title: "Status" },
      h(Row, { label: "DM list", subLabel: statusText(status.dmList, seen.dmList) }),
      h(Row, { label: "Unread DM bubbles", subLabel: statusText(status.bubbles, seen.bubbles) }),
      h(Row, { label: "Server channel list", subLabel: statusText(status.channelList, seen.channelList) }),
      h(Row, { label: "Message search", subLabel: statusText(status.search, seen.search) }),
      h(Row, { label: "Long-press menu", subLabel: statusText(status.menu, seen.menu) }),
      h(Row, { label: "Slash commands", subLabel: statusText(status.commands, true) }),
      h(Row, { label: "PIN box", subLabel: statusText(pinParts(), true) }),
      h(Row, { label: "Plugin version", subLabel: VERSION })
    );

    function page() {
      return h(
        ScrollView,
        { style: { flex: 1 }, contentContainerStyle: { padding: 12, paddingBottom: 48 } },
        h.apply(null, [Stack, { spacing: 16 }].concat(Array.prototype.slice.call(arguments), statusGroup))
      );
    }

    if (isLocked()) {
      return page(
        h(
          RowGroup,
          { title: "Locked" },
          h(Row, {
            label: "Enter PIN",
            subLabel: "Unlock to see and manage your hidden chats.",
            onPress: function () {
              requirePin(function () {
                unlocked = true;
                notify();
              });
            },
          })
        )
      );
    }

    var ids = markedIds();
    var rows = ids.map(function (id) {
      var info = describe(id);
      return h(Row, {
        key: id,
        label: info.name,
        subLabel: info.kind + " \u2022 tap to unhide",
        onPress: function () {
          unhide(id);
        },
      });
    });
    if (!rows.length) {
      rows = h(Row, {
        label: "Nothing hidden yet",
        subLabel: "Long-press a chat and choose Hide Chat, or send /hidechat inside it.",
      });
    }

    return page(
      h(
        RowGroup,
        { title: "Visibility" },
        h(SwitchRow, {
          label: "Show hidden chats",
          subLabel: "Puts them back in your lists for now. Same as /hiddenchats.",
          value: revealed,
          onValueChange: setRevealed,
        }),
        h(SwitchRow, {
          label: "Hide new and reopened chats",
          subLabel: "Only DMs you have open right now can show up. New ones, and closed ones that come back, stay hidden until you unhide them. Same as /hidenewchats.",
          value: !!newSince,
          onValueChange: setHideNew,
        }),
        h(SwitchRow, {
          label: "Re-hide when I leave Discord",
          subLabel: storage.pin
            ? "Always on while you have a PIN."
            : "Turns Show hidden chats off when the app goes to the background.",
          value: autoRehide(),
          disabled: !!storage.pin,
          onValueChange: function (value) {
            storage.autoRehide = value;
            update();
          },
        })
      ),
      h(
        RowGroup,
        { title: "Search" },
        h(SwitchRow, {
          label: "Hide me from message search",
          subLabel: "Searching on this phone leaves out messages you sent, replies and mentions of you, and messages with your username in them.",
          value: !!storage.hideMySearch,
          onValueChange: function (value) {
            storage.hideMySearch = value;
            update();
          },
        })
      ),
      h(
        RowGroup,
        { title: "PIN" },
        h(Row, {
          label: storage.pin ? "Change PIN" : "Set a PIN",
          subLabel: "Asked before hidden chats are shown, listed or unhidden.",
          onPress: function () {
            openPinBox("create", savePin);
          },
        }),
        storage.pin ? h(Row, { label: "Remove PIN", onPress: removePin }) : null
      ),
      h(RowGroup, { title: "Hidden chats (" + ids.length + ")" }, rows)
    );
  }

  // -------------------------------------------------------------- lifecycle

  function onLoad() {
    hidden = new Set(Array.isArray(storage.hidden) ? Array.from(storage.hidden) : []);
    newSince = storage.newSince || 0;
    oldRule = !!newSince && !Array.isArray(storage.known);
    var saved = oldRule ? storage.allowed : storage.known;
    known = new Set(Array.isArray(saved) ? Array.from(saved) : []);

    stores = {
      channel: findStore("ChannelStore"),
      dmSort: findStore("PrivateChannelSortStore"),
      dmUnread:
        findStore("PrivateChannelReadStateStore") ||
        attempt("finding the DM bubbles", function () {
          return metro.findByProps("getUnreadPrivateChannelIds");
        }),
      permission: findStore("PermissionStore"),
      readState: findStore("ReadStateStore"),
      selected: findStore("SelectedChannelStore"),
      guild: findStore("GuildStore"),
      user: findStore("UserStore"),
    };
    viewChannel = attempt("reading permissions", function () {
      return common.constants.Permissions.VIEW_CHANNEL;
    });
    if (viewChannel === undefined) viewChannel = BigInt(1024);

    attempt("DM list", patchDmList);
    attempt("channel list", patchChannelList);
    attempt("badges", patchBadges);
    attempt("message search", patchSearch);
    attempt("new chats", watchChats);
    attempt("converting old settings", upgrade);
    attempt("commands", addCommands);
    attempt("long-press menu", patchMenu);

    attempt("background watcher", function () {
      var subscription = common.ReactNative.AppState.addEventListener("change", function (state) {
        if (state === "background" && autoRehide()) setRevealed(false);
      });
      cleanups.push(function () {
        subscription.remove();
      });
    });

    // Kettu checks the web for plugin updates before starting each plugin, which
    // would leave hidden chats on screen until that finishes. Skip the check for
    // this plugin only. To update it, press Refetch in its plugin info.
    attempt("skipping the update check", function () {
      var entry = vendetta.plugins.plugins[vendetta.plugin.id];
      if (entry && entry.update) entry.update = false;
    });

    refresh(Array.from(hidden));
  }

  function onUnload() {
    cleanups.forEach(function (undo) {
      attempt("cleanup", undo);
    });
    cleanups = [];
    lastLists = {};
    refresh(Array.from(hidden)); // everything reappears once the hooks are gone
  }

  return { onLoad: onLoad, onUnload: onUnload, settings: Settings };
})()

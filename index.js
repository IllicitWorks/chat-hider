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

  var VERSION = "1.7.1";
  var metro = vendetta.metro;
  var common = metro.common;
  var storage = vendetta.plugin.storage;
  var logger = vendetta.logger;

  var hidden = new Set(); // channel ids, loaded from storage
  var newSince = 0; // when "Hide new and reopened chats" was turned on; 0 = off
  var known = new Set(); // DMs that may show up while that switch is on
  var caught = new Set(); // DMs that turned up since, from someone else
  var closedAt = 0; // when "Hide closed chats and ignored accounts" was tapped
  var openThen = new Set(); // DMs that were open then, so not on the hide list
  var hiddenUsers = new Set(); // accounts whose DM is hidden, open or not
  var hiddenFolders = new Set(); // server folder ids, as text
  var partners = {}; // hidden DM id -> account id, for when the DM is closed
  var oldRule = false; // settings from version 1.1 that still need converting
  var revealed = false; // true while hidden chats are temporarily shown
  var kettuHidden = false; // true while Kettu's pages are out of the settings
  var unlocked = false; // true after the PIN was entered, until you re-hide
  var stores = {};
  var cleanups = [];
  var listeners = new Set(); // settings page re-renderers
  var bypass = false; // true while the plugin itself reads a full list
  var lastLists = {}; // keeps filtered arrays identical between calls
  var status = {}; // what was found on this Discord version
  var seen = { dmList: 0, bubbles: 0, channelList: 0, search: 0, suggestions: 0, menu: 0, settingsList: 0, appearance: 0, serverBar: 0, folderMenu: 0, folderData: 0, rowsHidden: 0, totals: 0, pings: 0, mentionLists: 0 }; // how often each hook ran
  var viewChannel; // Discord's "can see this channel" permission bit
  var running = false; // between onLoad and onUnload
  var muteTimer; // waits a moment before muting, so quick changes go out together
  var muteBusy = false; // a mute request is on its way
  var muteAgain = false; // something changed while it was
  var muteFailed = false; // the last request did not go through
  var sent = {}; // chat id -> what was just sent, until Discord confirms it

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

  // Kettu starts plugins a moment before it puts its own tools on window.bunny,
  // so anything that needs them has to wait for that.
  function whenKettuIsReady(callback) {
    var timer;
    var tries = 0;
    function check() {
      if (typeof window !== "undefined" && window.bunny) return attempt("setup after Kettu", callback);
      if (tries++ < 600) timer = setTimeout(check, 100);
    }
    cleanups.push(function () {
      if (timer !== undefined) clearTimeout(timer);
    });
    check();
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
  function isAfter(id, time) {
    return Number(id) / 4194304 + 1420070400000 > time;
  }

  function hasMessageAfter(id, time) {
    var channel = getChannel(id);
    if (channel && isAfter(channel.lastMessageId, time)) return true;
    var reads = stores.readState;
    return !!reads && typeof reads.lastMessageId === "function" && isAfter(reads.lastMessageId(id), time);
  }

  // Covered by the "new and reopened" switch: not open when it was turned on.
  function isUnknown(id) {
    return !!newSince && !known.has(id);
  }

  // Covered by the button. Discord does not tell the app which chats are closed,
  // but an older chat that was not open when you tapped it must have been.
  function wasClosed(id) {
    return !!closedAt && !openThen.has(id) && !isAfter(id, closedAt);
  }

  // Is this DM new, or was it closed and has come back? A DM that is merely
  // unknown but silent is left alone: Discord may just have loaded it late.
  function isUninvited(id) {
    var unknown = isUnknown(id);
    var closed = wasClosed(id);
    if (!unknown && !closed) return false;
    if (caught.has(id) || (unknown && isAfter(id, newSince))) return true;
    return (unknown && !oldRule && hasMessageAfter(id, newSince)) || (closed && hasMessageAfter(id, closedAt));
  }

  function peopleIn(channel) {
    return [].concat((channel && (channel.recipients || channel.rawRecipients)) || []).map(function (person) {
      return person && typeof person === "object" ? person.id : person;
    });
  }

  // The other person in a one-to-one DM.
  function partnerOf(id) {
    var channel = getChannel(id);
    if (!channel) return partners[id];
    return channel.type === 1 ? peopleIn(channel)[0] : undefined;
  }

  function isWithHiddenUser(id) {
    return hiddenUsers.size > 0 && hiddenUsers.has(partnerOf(id));
  }

  // For ids that are known to be DMs.
  function isMarkedDm(id) {
    return hidden.has(id) || isUninvited(id) || isWithHiddenUser(id);
  }

  function nothingToHide() {
    return !hidden.size && !newSince && !closedAt && !hiddenUsers.size;
  }

  function isDm(channel) {
    return !!channel && !channel.guild_id && (channel.type === 1 || channel.type === 3);
  }

  // Marked = belongs to the hidden chats, whether or not they are shown now.
  function isMarked(id) {
    return !!id && (hidden.has(id) || (!nothingToHide() && isDm(getChannel(id)) && isMarkedDm(id)));
  }

  function isHidden(id) {
    return !revealed && isMarked(id);
  }

  // Like isMarked, but a server channel also counts when its category is
  // hidden, and a thread when its channel or that channel's category is.
  function isMarkedChat(id) {
    if (isMarked(id)) return true;
    if (!hidden.size) return false;
    var channel = getChannel(id);
    if (!channel || !channel.guild_id || !channel.parent_id) return false;
    if (hidden.has(channel.parent_id)) return true;
    var parent = getChannel(channel.parent_id);
    return !!(parent && parent.parent_id && hidden.has(parent.parent_id));
  }

  function isHiddenChat(id) {
    return !revealed && isMarkedChat(id);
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
    var fresh = nothingToHide() ? [] : attempt("listing chats", allDmIds) || [];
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
    if (!Array.isArray(list) || revealed || bypass || nothingToHide()) return list;

    var changed = false;
    var out = [];
    list.forEach(function (item, i) {
      if (Array.isArray(item)) {
        var inner = filterList(slot + "." + i, item);
        if (inner !== item) changed = true;
        out.push(inner);
      } else if (isMarkedDm(idOf(item))) {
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

  // The chat that is open right now keeps its real state, otherwise Discord
  // would not mark it as read while you are looking at it.
  function shouldMask(id) {
    if (!isHiddenChat(id)) return false;
    return !(stores.selected && stores.selected.getChannelId() === id);
  }

  function patchBadges() {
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
    // What Discord asks when it adds up a server's channels.
    patchAfter(stores.readState, "getGuildChannelUnreadState", function (args, ret) {
      var channel = args[0];
      if (!channel || !shouldMask(channel.id)) return ret;
      return Object.assign({}, ret, { mentionCount: 0, unread: false, isMentionLowImportance: false });
    });
  }

  // The numbers on the Home button, on server icons and on the app icon come
  // from a store that keeps running totals. Discord rebuilds those totals with
  // the hooks above (see recount), and these hooks take out anything hidden
  // that is still in them.
  function patchTotals() {
    var store = stores.guildRead;
    if (!store) return;

    function active() {
      return !revealed && (!nothingToHide() || hiddenFolders.size > 0);
    }

    // What hidden chats add to one server's numbers ("null" means the DMs).
    function hiddenPart(states, key, servers) {
      var part = { high: 0, low: 0 };
      var state = states[key];
      if (!state) return part;
      if (servers.has(key)) {
        return { high: state.highImportanceMentionCount || 0, low: state.lowImportanceMentionCount || 0 };
      }
      var counts = state.mentionCounts || {};
      Object.keys(counts).forEach(function (id) {
        var entry = counts[id];
        if (!entry || !shouldMask(id)) return;
        var count = typeof entry === "number" ? entry : entry.count || 0;
        if (entry.isMentionLowImportance) part.low += count;
        else part.high += count;
      });
      return part;
    }

    function states() {
      return (typeof store.getMutableGuildStates === "function" && store.getMutableGuildStates()) || {};
    }

    function keyOf(guildId) {
      return guildId === undefined || guildId === null ? "null" : String(guildId);
    }

    function lower(ret, by) {
      return typeof ret === "number" && by > 0 ? Math.max(0, ret - by) : ret;
    }

    var hooks = [
      patchAfter(store, "getMentionCount", function (args, ret) {
        if (!active()) return ret;
        seen.totals++;
        var part = hiddenPart(states(), keyOf(args[0]), serversInHiddenFolders());
        return lower(ret, part.high + part.low);
      }),
      patchAfter(store, "getTotalMentionCount", function (args, ret) {
        if (!active()) return ret;
        seen.totals++;
        var all = states();
        var servers = serversInHiddenFolders();
        var drop = 0;
        Object.keys(all).forEach(function (key) {
          if (args[0] === true && key === "null") return; // Discord left the DMs out
          drop += hiddenPart(all, key, servers).high;
        });
        return lower(ret, drop);
      }),
      patchAfter(store, "getPrivateChannelMentionCount", function (args, ret) {
        if (!active()) return ret;
        seen.totals++;
        return lower(ret, hiddenPart(states(), "null", new Set()).high);
      }),
      patchAfter(store, "getMentionCountForPrivateChannel", function (args, ret) {
        return shouldMask(args[0]) ? 0 : ret;
      }),
      patchAfter(store, "getHighImportanceMentionCountForChannel", function (args, ret) {
        return shouldMask(args[1]) ? 0 : ret;
      }),
    ];
    status.totals = hooks[0] || hooks[1];
  }

  // Makes Discord add everything up again with the hooks in place. This is an
  // action Discord itself sends when notification settings change.
  function recount() {
    if (stores.guildRead) {
      attempt("recounting badges", function () {
        var result = common.FluxDispatcher.dispatch({ type: "RECOMPUTE_READ_STATES" });
        if (result && typeof result.catch === "function") {
          result.catch(function (e) {
            logger.error("Chat Hider: recounting badges failed", e);
          });
        }
      });
    }
    [stores.guildRead, stores.mentions, stores.inbox].forEach(function (store) {
      if (store && typeof store.emitChange === "function") {
        attempt("refreshing counts", function () {
          store.emitChange();
        });
      }
    });
  }

  // Discord asks its notification settings whether a message may ping you.
  // Hidden chats answer like a muted chat set to "Nothing", also while they
  // are shown, so not even an @ in them makes a sound or a banner.
  function patchPings() {
    var store = stores.guildSettings;
    function quiet(channel) {
      if (!channel || !channel.id || !isMarkedChat(channel.id)) return false;
      seen.pings++;
      return true;
    }
    var noMessages = patchAfter(store, "allowNoMessages", function (args, ret) {
      return ret || quiet(args[0]);
    });
    patchAfter(store, "allowAllMessages", function (args, ret) {
      return ret && !quiet(args[0]);
    });
    var muted = patchAfter(store, "isGuildOrCategoryOrChannelMuted", function (args, ret) {
      return ret || quiet(getChannel(args[1]));
    });
    status.pings = noMessages || muted;
  }

  // The Mentions and Notifications tabs list messages that pinged you.
  function channelOfItem(item) {
    if (!item || typeof item !== "object") return undefined;
    var message = item.message || item;
    return message.channel_id || message.channelId || item.channel_id || item.channelId;
  }

  function dropHiddenMessages(slot, list) {
    if (!Array.isArray(list) || !list.length || revealed) return list;
    if (nothingToHide() && !hiddenFolders.size) return list;
    seen.mentionLists++;
    var servers = serversInHiddenFolders();
    var kept = list.filter(function (item) {
      var id = channelOfItem(item);
      if (!id) return true;
      if (isHiddenChat(id)) return false;
      var channel = getChannel(id);
      return !(channel && servers.has(channel.guild_id));
    });
    if (kept.length === list.length) return list;
    if (lastLists[slot] && sameItems(lastLists[slot], kept)) return lastLists[slot];
    lastLists[slot] = kept;
    return kept;
  }

  function patchMentionLists() {
    var mentions = stores.mentions;
    var found = false;
    ["getMentions", "getSettingsFilteredMentions"].forEach(function (method) {
      if (
        patchAfter(mentions, method, function (args, ret) {
          return dropHiddenMessages("mentions." + method, ret);
        })
      ) {
        found = true;
      }
    });
    patchAfter(mentions, "getMentionCountForChannel", function (args, ret) {
      return isHiddenChat(args[0]) ? 0 : ret;
    });

    // The Notifications tab reads a getter, so this one is wrapped by hand.
    var inbox = stores.inbox;
    var proto = inbox && Object.getPrototypeOf(inbox);
    var described;
    while (proto && !described) {
      described = Object.getOwnPropertyDescriptor(proto, "items");
      proto = Object.getPrototypeOf(proto);
    }
    if (inbox && described && typeof described.get === "function" && !Object.prototype.hasOwnProperty.call(inbox, "items")) {
      var read = described.get;
      Object.defineProperty(inbox, "items", {
        configurable: true,
        get: function () {
          var list = read.call(this);
          return attempt("filtering notifications", function () {
            return dropHiddenMessages("inbox", list);
          }) || list;
        },
      });
      cleanups.push(function () {
        delete inbox.items;
      });
      found = true;
    }
    status.mentionLists = found;
  }

  // Everyone you hid: accounts, and the other person in each hidden DM.
  function hiddenPeople() {
    var people = new Set(hiddenUsers);
    markedIds().forEach(function (id) {
      var person = partnerOf(id);
      if (person) people.add(person);
    });
    return people;
  }

  // --------------------------------------------------------- message search

  // Discord's servers do the searching, so this drops unwanted messages from
  // the answer before the app sees it. It cannot change anyone else's search.

  function getMe() {
    var me = stores.user && stores.user.getCurrentUser && stores.user.getCurrentUser();
    return me && me.id ? me : undefined;
  }

  // Who has to stay out of search right now, by id and by username.
  function excludedPeople() {
    var ids = new Set();
    var names = [];
    var me = getMe();
    function exclude(user, id) {
      ids.add(id);
      if (user && user.username) names.push(user.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
    if (storage.hideMySearch && me) exclude(me, me.id);
    if (storage.hidePeopleSearch && !revealed) {
      hiddenPeople().forEach(function (id) {
        if (!me || id !== me.id) exclude(stores.user && stores.user.getUser(id), id);
      });
    }
    return {
      ids: ids,
      // A username only counts as a word of its own, so "sam" misses "same".
      names: names.length ? new RegExp("(^|[^a-z0-9_.])(" + names.join("|") + ")(?![a-z0-9_])", "i") : undefined,
    };
  }

  function isAbout(message, people) {
    function isListed(user) {
      return !!user && people.ids.has(user.id);
    }
    if (isListed(message.author) || (message.mentions || []).some(isListed)) return true;
    if (message.referenced_message && isListed(message.referenced_message.author)) return true;
    return !!people.names && !!message.content && people.names.test(message.content);
  }

  function isInHiddenChat(message) {
    if (revealed) return false;
    var channel = getChannel(message.channel_id);
    // Not loaded means a closed DM, so go by who wrote the message.
    if (!channel && message.author && hiddenUsers.has(message.author.id)) return true;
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

  function asksOnlyFor(query, people) {
    return ["author_id", "mentions"].some(function (field) {
      var asked = askedFor(query, field);
      return (
        asked.length > 0 &&
        asked.every(function (id) {
          return people.ids.has(id);
        })
      );
    });
  }

  function filterResults(results, query, people) {
    if (!results || !Array.isArray(results.messages)) return results;
    if (asksOnlyFor(query, people)) {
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
        return !!message && (isAbout(message, people) || isInHiddenChat(message));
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
    if (!body) return response;
    var people = excludedPeople();
    if (!people.ids.size && (revealed || nothingToHide())) return response;

    var out;
    if (body.tabs) {
      // The Friends/Messages tab and newer server search: one result per tab.
      var asked = (request.body && request.body.tabs) || {};
      var tabs = {};
      Object.keys(body.tabs).forEach(function (name) {
        tabs[name] = filterResults(body.tabs[name], asked[name], people);
      });
      out = Object.assign({}, body, { tabs: tabs });
    } else {
      out = filterResults(body, request.query || request.url, people);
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

  // The people and chats Discord suggests while you type a name.
  function patchSuggestions() {
    var module =
      metro.findByProps("queryUsers", "queryGuildUsers", "queryChannelUsers") || metro.findByProps("queryFriends");
    status.suggestions = false;
    Object.keys(module || {}).forEach(function (method) {
      if (!/^query[A-Z]/.test(method)) return;
      var hooked = patchAfter(module, method, function (args, ret) {
        if (!Array.isArray(ret) || !ret.length) return ret;
        seen.suggestions++;
        return (
          attempt("filtering suggestions", function () {
            var people = excludedPeople();
            var servers = serversInHiddenFolders();
            var kept = ret.filter(function (item) {
              var record = item && (item.record || item.user);
              if (!record || !record.id) return true;
              if (people.ids.has(record.id)) return false;
              if (servers.has(record.id) || servers.has(record.guild_id)) return false;
              return !(isHidden(record.id) || isHidden(record.parent_id));
            });
            return kept.length === ret.length ? ret : kept;
          }) || ret
        );
      });
      if (hooked) status.suggestions = true;
    });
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

    if (hiddenFolders.size) refreshBar();
    recount();
    scheduleMuteSync(2000);
    notify();
  }

  // ------------------------------------------------ muting hidden chats in Discord

  // Push notifications come from Discord's servers, so while the app is closed
  // only a real mute keeps them away. Each chat's old setting is kept and put
  // back when it is unhidden or the switch is turned off. Chats you had muted
  // forever yourself are left alone.

  function muteOn() {
    return storage.muteInDiscord !== false;
  }

  function restApi() {
    var module = metro.findByProps("HTTP", "get", "post") || metro.findByProps("getAPIBaseURL", "get", "post");
    if (!module) return undefined;
    if (module.HTTP && typeof module.HTTP.patch === "function") return module.HTTP;
    return typeof module.patch === "function" ? module : undefined;
  }

  // null for a DM, the server id for a server channel, undefined if unknown.
  function guildKeyOf(id) {
    var channel = getChannel(id);
    if (channel) {
      if (isDm(channel)) return null;
      return channel.guild_id ? String(channel.guild_id) : undefined;
    }
    return partners[id] ? null : undefined; // a hidden DM that is closed right now
  }

  function overrideOf(guild, id) {
    if (sent[id] && Date.now() - sent[id].at < 60000) return sent[id].settings; // not confirmed yet
    var store = stores.guildSettings;
    var all = store && typeof store.getChannelOverrides === "function" ? store.getChannelOverrides(guild) : undefined;
    return (all && all[id]) || {};
  }

  // Muted until turned back on, and for server channels also set to "Nothing".
  function isSilenced(guild, setting) {
    var forGood = !!setting.muted && (!setting.mute_config || !setting.mute_config.end_time);
    return forGood && (guild === null || setting.message_notifications === 2);
  }

  function silence(guild) {
    var setting = { muted: true, mute_config: null };
    if (guild !== null) setting.message_notifications = 2;
    return setting;
  }

  function scheduleMuteSync(delay) {
    if (!running) return;
    if (muteTimer !== undefined) clearTimeout(muteTimer);
    muteTimer = setTimeout(function () {
      attempt("muting hidden chats", syncMutes);
    }, delay);
  }

  function syncMutes() {
    if (!running || !status.mute) return;
    if (muteBusy) {
      muteAgain = true;
      return;
    }
    if (!stores.user || !stores.user.getCurrentUser || !stores.user.getCurrentUser()) return scheduleMuteSync(10000);

    var records = Object.assign({}, storage.mutedByMe);
    var wanted = {};
    if (muteOn()) {
      markedIds().forEach(function (id) {
        var guild = guildKeyOf(id);
        if (guild !== undefined) wanted[id] = guild;
      });
    }

    var jobs = {}; // "@me" or a server id -> list of changes
    function change(guild, id, setting, previous) {
      var key = guild === null ? "@me" : guild;
      (jobs[key] = jobs[key] || []).push({ id: id, setting: setting, previous: previous });
    }

    Object.keys(wanted).forEach(function (id) {
      var guild = wanted[id];
      var now = overrideOf(guild, id);
      if (records[id]) {
        // Muted before, but not any more: mute it again.
        if (!isSilenced(guild, now)) change(guild, id, silence(guild), records[id]);
        return;
      }
      if (isSilenced(guild, now)) return; // you muted it yourself, so it stays yours
      var before = { muted: !!now.muted, mute_config: now.mute_config || null };
      if (guild !== null) {
        before.message_notifications = typeof now.message_notifications === "number" ? now.message_notifications : 3;
      }
      records[id] = { guild: guild, before: before };
      change(guild, id, silence(guild), undefined);
    });

    Object.keys(records).forEach(function (id) {
      if (Object.prototype.hasOwnProperty.call(wanted, id)) return;
      var record = records[id];
      delete records[id];
      // Only put it back if it is still muted the way this plugin muted it.
      if (isSilenced(record.guild, overrideOf(record.guild, id))) change(record.guild, id, record.before, record);
    });

    // Saved first, so a request cut off by closing the app can still be undone.
    storage.mutedByMe = records;
    var keys = Object.keys(jobs);
    if (!keys.length) return notify();

    var api = restApi();
    muteBusy = true;
    var requests = [];
    var guildBody = {};
    var guildChanges = [];
    keys.forEach(function (key) {
      var overrides = {};
      jobs[key].forEach(function (item) {
        overrides[item.id] = item.setting;
      });
      if (key === "@me") {
        requests.push(send(api, { url: "/users/@me/guilds/@me/settings", body: { channel_overrides: overrides } }, jobs[key]));
      } else {
        guildBody[key] = { channel_overrides: overrides };
        guildChanges = guildChanges.concat(jobs[key]);
      }
    });
    if (guildChanges.length) {
      requests.push(send(api, { url: "/users/@me/guilds/settings", body: { guilds: guildBody } }, guildChanges));
    }
    Promise.all(requests).then(function (results) {
      muteBusy = false;
      muteFailed = results.indexOf(false) !== -1;
      if (muteAgain) {
        muteAgain = false;
        scheduleMuteSync(500);
      }
      notify();
    });
  }

  // Resolves to true or false, never rejects. A failed change is undone in the
  // saved list, so the next try (at the next change or app start) repeats it.
  function send(api, request, changes) {
    function undo(error) {
      logger.error("Chat Hider: muting in Discord failed", error);
      var records = Object.assign({}, storage.mutedByMe);
      changes.forEach(function (item) {
        if (item.previous) records[item.id] = item.previous;
        else delete records[item.id];
      });
      storage.mutedByMe = records;
      return false;
    }
    var pending;
    try {
      pending = Promise.resolve(api.patch(request));
    } catch (e) {
      return Promise.resolve(undo(e));
    }
    return pending.then(function (response) {
      if (response && (response.ok === false || response.status >= 400)) return undo(new Error("status " + response.status));
      var at = Date.now();
      changes.forEach(function (item) {
        sent[item.id] = { at: at, settings: item.setting };
      });
      return true;
    }, undo);
  }

  function watchMutes() {
    status.mute = !!restApi() && !!stores.guildSettings;
    if (!status.mute) return;
    // Settings arrive again each time Discord connects.
    function handler() {
      scheduleMuteSync(3000);
    }
    common.FluxDispatcher.subscribe("CONNECTION_OPEN", handler);
    cleanups.push(function () {
      common.FluxDispatcher.unsubscribe("CONNECTION_OPEN", handler);
    });
  }

  function setMuteInDiscord(on) {
    storage.muteInDiscord = on;
    scheduleMuteSync(0);
    toast(on ? "Hidden chats will be muted in Discord" : "Putting back the old mute settings", on ? "EyeSlashIcon" : "EyeIcon");
    notify();
  }

  function muteStatus() {
    if (!status.mute) return "Not found on this Discord version";
    if (!muteOn()) return "Off";
    if (muteFailed) return "Last try failed. Tries again at the next change or app start";
    var count = Object.keys(storage.mutedByMe || {}).length;
    return count ? "Working, " + count + (count === 1 ? " chat muted" : " chats muted") : "Ready, not used yet";
  }

  function save() {
    storage.hidden = Array.from(hidden);
    storage[oldRule ? "allowed" : "known"] = Array.from(known);
    storage.openThen = Array.from(openThen);
    storage.hiddenUsers = Array.from(hiddenUsers);
    var kept = {};
    hidden.forEach(function (id) {
      var person = partnerOf(id);
      if (person) kept[id] = person;
    });
    partners = kept;
    storage.partners = Object.assign({}, kept);
  }

  // From now on neither the switch nor the button hides this DM.
  function welcome(id) {
    caught.delete(id);
    if (newSince) known.add(id);
    if (wasClosed(id)) openThen.add(id);
  }

  function setHidden(id, hide) {
    if (!id) return;
    if (hide) {
      hidden.add(id);
    } else {
      hidden.delete(id);
      welcome(id);
      hiddenUsers.delete(partnerOf(id));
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
      caught.clear();
    }
    storage.newSince = newSince;
    save();
    refresh([]);
  }

  // ------------------------------------- closed chats and ignored accounts

  function ignoredIds() {
    var relations = stores.relationship;
    if (!relations) return undefined;
    if (typeof relations.getIgnoredIDs === "function") return Array.from(relations.getIgnoredIDs());
    if (typeof relations.isIgnored !== "function" || !stores.user || !stores.user.getUsers) return undefined;
    return Object.keys(stores.user.getUsers()).filter(function (id) {
      return relations.isIgnored(id);
    });
  }

  function hideClosedAndIgnored() {
    // Chats that already came back would count as open, so pin them down first.
    markedIds().forEach(function (id) {
      hidden.add(id);
    });
    closedAt = Date.now();
    openThen = new Set(allDmIds());
    storage.closedAt = closedAt;

    var ignored = attempt("reading ignored accounts", ignoredIds);
    var before = hiddenUsers.size;
    (ignored || []).forEach(function (id) {
      hiddenUsers.add(id);
    });
    var added = hiddenUsers.size - before;
    save();
    refresh([]);
    if (!ignored) return toast("Closed chats hidden. Ignored accounts could not be read", "EyeSlashIcon");
    toast("Closed chats hidden, plus " + added + (added === 1 ? " ignored account" : " ignored accounts"), "EyeSlashIcon");
  }

  // Chats that already tried to come back stay in the list.
  function allowClosed() {
    allDmIds()
      .filter(function (id) {
        return wasClosed(id) && isUninvited(id);
      })
      .forEach(function (id) {
        hidden.add(id);
      });
    closedAt = 0;
    openThen.clear();
    storage.closedAt = 0;
    save();
    refresh([]);
    toast("Closed chats can come back now", "EyeIcon");
  }

  function unhideUser(id) {
    hiddenUsers.delete(id);
    save();
    refresh([]);
    toast("Account is visible again", "EyeIcon");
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
      return peopleIn({ recipients: people }).sort().join();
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
      welcome(id);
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
      if (!isDm(channel) || !(isUnknown(channel.id) || wasClosed(channel.id))) return;
      var key = keyOf(peopleIn(channel));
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

  // ------------------------------------------- Kettu's place in the settings

  // Re-renders a component whenever something in this plugin changes.
  function useUpdates() {
    var React = common.React;
    var update = React.useReducer(function (n) {
      return n + 1;
    }, 0)[1];
    React.useEffect(function () {
      listeners.add(update);
      return function () {
        listeners.delete(update);
      };
    }, []);
    return update;
  }

  function setKettuHidden(hide) {
    // Never hide it without a working way back.
    if (hide && status.settingsList === undefined) return toast("Kettu is still starting. Try again in a moment", "LockIcon");
    if (hide && !status.settingsList) return toast("Could not reach Kettu's settings list, so nothing was hidden", "LockIcon");
    if (hide && !status.appearance) return toast("Could not add the Appearance switch, so nothing was hidden", "LockIcon");
    kettuHidden = hide;
    storage.hideKettu = hide;
    notify();
    toast(hide ? "Kettu hidden. Bring it back in Appearance" : "Kettu is back. Reopen Settings to see it", hide ? "EyeSlashIcon" : "EyeIcon");
  }

  function showKettu() {
    requirePin(function () {
      setKettuHidden(false);
    });
  }

  function patchSettingsList() {
    var ui = typeof window !== "undefined" && window.bunny && window.bunny.ui;
    var sections = ui && ui.settings && ui.settings.registeredSections;
    status.settingsList = false;
    if (!sections) return;

    // Kettu asks each of its rows whether it should show. Answer for it.
    function guardRows() {
      Object.keys(sections).forEach(function (name) {
        sections[name].forEach(function (row) {
          var original = row.usePredicate;
          if (original && original.isChatHider) return;
          function usePredicate() {
            var visible = original ? original() : true;
            return visible && !kettuHidden;
          }
          usePredicate.isChatHider = true;
          row.usePredicate = usePredicate;
          cleanups.push(function () {
            if (row.usePredicate === usePredicate) row.usePredicate = original;
          });
        });
      });
    }
    guardRows();

    function removeHeadings(list) {
      seen.settingsList++;
      guardRows();
      if (!kettuHidden || !Array.isArray(list)) return;
      for (var i = list.length - 1; i >= 0; i--) {
        var name = list[i] && list[i].label;
        if (typeof name === "string" && list[i].title === name && sections[name]) list.splice(i, 1);
      }
    }

    // Kettu adds its sections right after Discord builds the list. This runs
    // after Kettu, and takes the headings out again.
    var viaList = patchAfter(metro.findByProps("createList"), "createList", function (args, ret) {
      attempt("cleaning the settings list", function () {
        removeHeadings(args[0] && args[0].sections);
      });
      return ret;
    });
    // Where Discord has no createList, Kettu edits the settings page itself.
    status.settingsList =
      viaList ||
      patchAfter(metro.findByName("SettingsOverviewScreen", false), "default", function (args, ret) {
        attempt("cleaning the settings page", function () {
          var holder = vendetta.utils.findInReactTree(ret, function (node) {
            return !!node && !!node.props && Array.isArray(node.props.sections);
          });
          removeHeadings(holder && holder.props.sections);
        });
        return ret;
      });
  }

  function KettuSwitch() {
    var h = common.React.createElement;
    var SwitchRow = component("TableSwitchRow");
    var RowGroup = component("TableRowGroup");
    useUpdates();
    common.React.useEffect(function () {
      seen.appearance++;
      if (!storage.appearanceSeen) storage.appearanceSeen = true;
    }, []);
    if (!SwitchRow || !RowGroup) return null;
    return h(
      common.ReactNative.View,
      { style: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 36 } },
      h(
        RowGroup,
        null,
        h(SwitchRow, {
          label: "Show Kettu in settings",
          subLabel: "Its plugins, themes, fonts and other pages.",
          value: !kettuHidden,
          onValueChange: function (show) {
            if (show) showKettu();
            else setKettuHidden(true);
          },
        })
      )
    );
  }

  // Discord's Appearance page, wherever this version keeps it.
  function findAppearance() {
    var constants = metro.findByProps("SETTING_RENDERER_CONFIG");
    var config = constants && constants.SETTING_RENDERER_CONFIG;
    if (!config) return undefined;
    function isPage(entry) {
      return !!entry && entry.type === "route" && !!entry.screen && typeof entry.screen.getComponent === "function";
    }
    if (isPage(config.APPEARANCE)) return config.APPEARANCE;
    var key = Object.keys(config).find(function (name) {
      return isPage(config[name]) && /appearance/i.test(name + " " + config[name].screen.route);
    });
    return config[key];
  }

  function patchAppearance() {
    var entry = findAppearance();
    var pages = new WeakMap(); // one wrapper per page, so React keeps it mounted
    status.appearance =
      !!entry &&
      patchAfter(entry.screen, "getComponent", function (args, Page) {
        if (!Page || (typeof Page !== "function" && typeof Page !== "object")) return Page;
        if (!pages.has(Page)) {
          pages.set(Page, function AppearanceWithKettu(props) {
            var h = common.React.createElement;
            return h(common.ReactNative.View, { style: { flex: 1 } }, h(Page, props), h(KettuSwitch));
          });
        }
        return pages.get(Page);
      });
  }

  // --------------------------------------------------------- server folders

  // Two layers. First, the lists Discord reads to show your servers leave out
  // hidden folders. Second, a row that still turns up in the server bar is
  // collapsed. What Discord saves to your account is never changed: the lists
  // it saves from (getGuildFolders, getCompatibleGuildFolders) stay complete,
  // and so do all others while you rearrange servers.

  var bar = {}; // the server bar's list, as it was last drawn
  var folderRevision = 0; // goes up whenever the shown folders change
  var completeUntil = 0; // until then every list is complete
  var keptNodes = new WeakMap(); // keeps shortened lists identical between calls
  var shownTree; // the last shortened tree

  function allFolders() {
    var store = stores.sortedGuild;
    if (!store) return [];
    var read = store.getGuildFolders || store.getCompatibleGuildFolders;
    return (read ? read.call(store) || [] : []).filter(function (folder) {
      return !!folder && folder.folderId !== undefined && folder.folderId !== null;
    });
  }

  function isHiddenFolder(id) {
    return !revealed && id !== undefined && id !== null && hiddenFolders.has(String(id));
  }

  function folderName(folder) {
    if (folder.folderName) return folder.folderName;
    var names = (folder.guildIds || []).slice(0, 3).map(function (id) {
      var guild = stores.guild && stores.guild.getGuild(id);
      return guild && guild.name;
    });
    return names.filter(Boolean).join(", ") || "Unnamed folder";
  }

  function serversInHiddenFolders() {
    var servers = new Set();
    if (revealed || !hiddenFolders.size) return servers;
    allFolders().forEach(function (folder) {
      if (!hiddenFolders.has(String(folder.folderId))) return;
      (folder.guildIds || []).forEach(function (id) {
        servers.add(id);
      });
    });
    return servers;
  }

  function isHiddenNode(node) {
    if (!node || typeof node !== "object") return false;
    if (node.type === "folder" && isHiddenFolder(node.id)) return true;
    return isHiddenFolder(node.folderId) || isHiddenFolder(node.parentId);
  }

  function showsEverything() {
    return bypass || revealed || !hiddenFolders.size || Date.now() < completeUntil;
  }

  function withoutHidden(list) {
    if (!Array.isArray(list)) return list;
    var changed = false;
    var out = [];
    list.forEach(function (item) {
      if (isHiddenNode(item)) {
        changed = true;
        return;
      }
      var inner = Array.isArray(item) ? withoutHidden(item) : item;
      if (inner !== item) changed = true;
      if (inner !== item && !inner.length) return;
      out.push(inner);
    });
    if (!changed) return list;
    var before = keptNodes.get(list);
    if (before && sameItems(before, out)) return before;
    keptNodes.set(list, out);
    return out;
  }

  // The same tree, minus hidden folders. A stand-in rather than a copy, so
  // everything else about it keeps working on the real one.
  function treeWithoutHidden(tree) {
    if (!tree || !tree.root) return tree;
    var kept = withoutHidden(tree.root.children);
    if (kept === tree.root.children) return tree;
    var last = shownTree;
    if (
      last &&
      last.tree === tree &&
      last.kept === kept &&
      last.version === tree.version &&
      last.revision === folderRevision
    ) {
      return last.view;
    }
    var root = Object.assign(Object.create(Object.getPrototypeOf(tree.root)), tree.root, { children: kept });
    // A version of its own, because Discord redraws when the version changes.
    var version = typeof tree.version === "number" ? tree.version + ((folderRevision % 900) + 1) / 1000 : tree.version;
    var view = new Proxy(tree, {
      get: function (target, name) {
        if (name === "root") return root;
        if (name === "version") return version;
        var value = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return function () {
          var out = value.apply(target, arguments);
          // A server in a hidden folder must not lead to that folder: Discord
          // climbs up to it to scroll there, and never stops if it is missing.
          return isHiddenNode(out) ? undefined : withoutHidden(out);
        };
      },
    });
    shownTree = { tree: tree, kept: kept, version: tree.version, revision: folderRevision, view: view };
    return view;
  }

  function patchFolderData() {
    var store = stores.sortedGuild;
    function hook(method, change) {
      return patchAfter(store, method, function (args, ret) {
        if (showsEverything()) return ret;
        return (
          attempt("leaving out folders", function () {
            var out = change(ret);
            if (out !== ret) seen.folderData++;
            return out;
          }) || ret
        );
      });
    }
    status.folderData = hook("getGuildsTree", treeWithoutHidden);
    hook("getFastListGuildFolders", withoutHidden);
    hook("getFlattenedGuildFolderList", withoutHidden);
    if (!status.folderData) return;

    // Moving servers or editing folders makes Discord save the arrangement right
    // after one of these, so give it complete lists until that is done.
    var timer;
    function pause() {
      if (!hiddenFolders.size) return;
      completeUntil = Date.now() + 1500;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(function () {
        completeUntil = 0;
        refreshBar();
      }, 1500);
    }
    ["GUILD_MOVE_BY_ID", "GUILD_FOLDER_CREATE_LOCAL", "GUILD_FOLDER_EDIT_LOCAL", "GUILD_FOLDER_DELETE_LOCAL"].forEach(
      function (type) {
        common.FluxDispatcher.subscribe(type, pause);
        cleanups.push(function () {
          common.FluxDispatcher.unsubscribe(type, pause);
        });
      }
    );
    cleanups.push(function () {
      if (timer !== undefined) clearTimeout(timer);
      completeUntil = 0;
    });
  }

  // The server or folder a row stands for, read from what the row is given.
  function nodeIn(element, depth) {
    var props = element && element.props;
    if (!props || depth > 4) return undefined;
    if (props.folderId !== undefined && props.folderId !== null) return { type: "folder", id: props.folderId };
    var keys = Object.keys(props);
    for (var i = 0; i < keys.length; i++) {
      var value = props[keys[i]];
      if (!value || typeof value !== "object" || value.id === undefined) continue;
      if (value.type === "folder" || value.type === "guild") return value;
    }
    var children = [].concat(props.children);
    for (var j = 0; j < children.length; j++) {
      var found = nodeIn(children[j], depth + 1);
      if (found) return found;
    }
    return undefined;
  }

  function allNodes() {
    var store = stores.sortedGuild;
    bypass = true;
    try {
      var tree = store && store.getGuildsTree && store.getGuildsTree();
      return (tree && tree.root && tree.root.children) || [];
    } finally {
      bypass = false;
    }
  }

  // If the row does not say, go by its position: the section with one row per
  // top-level server or folder is in the same order as Discord's own list.
  function nodeAt(section, item) {
    var nodes = allNodes();
    var sections = bar.sections || [];
    // Already without them? Then positions belong to the shortened list.
    if (sections.indexOf(withoutHidden(nodes).length, 1) !== -1) return undefined;
    if (!nodes.length || section < 1 || sections.lastIndexOf(nodes.length) !== section) return undefined;
    return nodes[item];
  }

  function isHiddenRow(element, section, item) {
    if (revealed || !hiddenFolders.size || typeof item !== "number") return false;
    var node = nodeIn(element, 0) || nodeAt(section, item);
    return isHiddenNode(node);
  }

  // One wrapper per original function, so the list is not rebuilt for nothing.
  var drawers = new WeakMap();
  var sizers = new WeakMap();

  function extendBar(list, ref) {
    if (!list || typeof list.renderItem !== "function" || drawers.get(list.renderItem) === true) return;
    var draw = list.renderItem;
    var size = list.itemSize;
    bar.draw = draw;
    bar.sections = list.sections;
    bar.ref = list.ref || ref || bar.ref;

    if (!drawers.has(draw)) {
      var drawRow = function (section, item, instance) {
        if (instance && typeof instance.getSectionItemFromPosition === "function") bar.instance = instance;
        var element = draw.apply(this, arguments);
        seen.serverBar++;
        var hide = attempt("checking a server row", function () {
          return isHiddenRow(element, section, item);
        });
        if (!hide) return element;
        seen.rowsHidden++;
        return common.React.createElement(common.ReactNative.View, { key: element.key });
      };
      drawers.set(draw, drawRow);
      drawers.set(drawRow, true); // already ours
    }
    list.renderItem = drawers.get(draw);

    if (size === undefined || sizers.get(size) === true) return;
    var sizeRow = typeof size === "function" ? sizers.get(size) : undefined;
    if (!sizeRow) {
      sizeRow = function (section, item) {
        var hide =
          hiddenFolders.size > 0 &&
          typeof item === "number" &&
          attempt("measuring a server row", function () {
            return isHiddenRow(bar.draw(section, item), section, item);
          });
        if (hide) return 0;
        return typeof size === "function" ? size.apply(this, arguments) : size;
      };
      if (typeof size === "function") sizers.set(size, sizeRow);
      sizers.set(sizeRow, true);
    }
    list.itemSize = sizeRow;
  }

  function refreshBar() {
    folderRevision++;
    attempt("refreshing the server list", function () {
      if (stores.sortedGuild) stores.sortedGuild.emitChange();
    });
    attempt("redrawing the server bar", function () {
      var list = (bar.ref && bar.ref.current) || bar.instance;
      var redraw = list && (list.forceUpdate || list.computeBlocks);
      if (!redraw) return;
      if (list.state && list.state.fastListComputer) list.state.fastListComputer.dirty = true;
      redraw.call(list);
    });
  }

  function setFolderHidden(id, hide) {
    if (hide) hiddenFolders.add(String(id));
    else hiddenFolders.delete(String(id));
    storage.hiddenFolders = Array.from(hiddenFolders);
    refreshBar();
    notify();
    if (hide && revealed) toast("Folder will hide when you turn off Show hidden chats", "EyeSlashIcon");
    else if (hide) toast("Folder hidden. Use /hiddenchats to see it", "EyeSlashIcon");
    else toast("Folder is visible again", "EyeIcon");
  }

  function addFolderItem(folderId, items) {
    if (!Array.isArray(items) || folderId === undefined || folderId === null || !(status.folderData || status.serverBar)) return items;
    var isOn = hiddenFolders.has(String(folderId));
    function labelOf(item) {
      return String((item && (item.label || item.title)) || "");
    }
    function insert(list) {
      var at = list.findIndex(function (item) {
        return /edit folder|folder settings/i.test(labelOf(item));
      });
      var out = list.slice();
      out.splice(at === -1 ? out.length : at + 1, 0, {
        label: isOn ? "Unhide Folder" : "Hide Folder",
        iconSource: icon(isOn ? "EyeIcon" : "EyeSlashIcon"),
        action: function () {
          if (!isOn) return setFolderHidden(folderId, true);
          requirePin(function () {
            setFolderHidden(folderId, false);
          });
        },
      });
      return out;
    }
    if (
      [].concat.apply([], items).some(function (item) {
        return /^(Hide|Unhide) Folder$/.test(labelOf(item));
      })
    ) {
      return items;
    }
    seen.folderMenu++;
    if (!Array.isArray(items[0])) return insert(items);
    // Some menus come as groups of items: use the group with Edit Folder.
    var group = items.findIndex(function (list) {
      return list.some(function (item) {
        return /edit folder|folder settings/i.test(labelOf(item));
      });
    });
    if (group === -1) group = items.length - 1;
    return items.map(function (list, i) {
      return i === group ? insert(list) : list;
    });
  }

  function patchFolders() {
    var done = new WeakSet();
    var tries = 0;
    var timer;

    // Discord holds copies of some modules, and drops function names in some
    // versions, so go through everything loaded, by name and by file name.
    function scan() {
      var modules = metro.modules || window.modules || {};
      Object.keys(modules).forEach(function (id) {
        try {
          var entry = modules[id];
          var exported = entry && entry.isInitialized && entry.publicModule && entry.publicModule.exports;
          if (!exported || done.has(exported)) return;
          var name = typeof exported.default === "function" ? exported.default.name : "";
          var path = String(entry.__filePath || "");
          var is = function (wanted) {
            return !!name && name === wanted ? true : typeof exported.default === "function" && path.indexOf("/" + wanted + ".") !== -1;
          };
          if (is("useGuildsBarProps")) {
            done.add(exported);
            var hooked = patchAfter(exported, "default", function (args, ret) {
              attempt("extending the server bar", function () {
                extendBar(ret && ret.listDataProps, ret && ret.listProps && ret.listProps.ref);
              });
              return ret;
            });
            if (hooked) status.serverBar = true;
          }
          var menu = is("getGuildsBarFolderMenuItems")
            ? "default"
            : typeof exported.getGuildFolderMenuItems === "function"
            ? "getGuildFolderMenuItems"
            : undefined;
          if (menu) {
            done.add(exported);
            var added = patchAfter(exported, menu, function (args, ret) {
              return (
                attempt("adding to the folder menu", function () {
                  return addFolderItem(args[0], ret);
                }) || ret
              );
            });
            if (added) status.folderMenu = true;
          }
        } catch (e) {
          // A module that cannot be read is not one of ours.
        }
      });
    }

    // Last resort: catch the server bar's list by its id when it is created.
    function watchElements() {
      var runtime = metro.findByProps("jsx", "jsxs");
      ["jsx", "jsxs"].forEach(function (method) {
        if (!runtime || typeof runtime[method] !== "function") return;
        cleanups.push(
          vendetta.patcher.before(method, runtime, function (args) {
            var props = args[1];
            if (!props || typeof props.nativeID !== "string" || !Array.isArray(props.sections)) return;
            if (props.nativeID.indexOf("guilds-bar-fast-list") !== 0) return;
            attempt("extending the server bar", function () {
              extendBar(props);
            });
          })
        );
        status.serverBar = true;
      });
    }

    function look() {
      scan();
      if (status.serverBar && status.folderMenu) return;
      if (tries++ < 20) timer = setTimeout(look, 1000);
      else if (!status.serverBar) watchElements();
    }

    status.serverBar = false;
    status.folderMenu = false;
    attempt("folder lists", patchFolderData);
    cleanups.push(function () {
      if (timer !== undefined) clearTimeout(timer);
    });
    // Searching once makes Kettu load these modules if they are not in yet.
    attempt("loading the server bar", function () {
      metro.find(function (m) {
        return !!m && !!m.default && m.default.name === "useGuildsBarProps";
      });
    });
    attempt("loading the folder menu", function () {
      metro.find(function (m) {
        return !!m && !!m.default && m.default.name === "getGuildsBarFolderMenuItems";
      });
    });
    look();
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

    register("showkettu", "Bring Kettu back into Settings after hiding it", function () {
      if (kettuHidden) showKettu();
      else toast("Kettu is already in Settings", "EyeIcon");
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
      return loader && loader.metro.findByFilePath("modules/channel/native/ChannelLongPressActionSheet.tsx", false);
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
            // DMs and group DMs get no row: hide them with /hidechat or the settings.
            if (channel && !isDm(channel)) addRow(tree, channel);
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

  function nameOf(userId) {
    var user = stores.user && stores.user.getUser(userId);
    return user && (user.globalName || user.username);
  }

  function describe(id) {
    var channel = getChannel(id);
    if (!channel) {
      var partner = partners[id];
      if (!partner) return { name: "Chat " + id, kind: "Not loaded yet" };
      return { name: nameOf(partner) || "Account " + partner, kind: "Closed direct message" };
    }

    var origin = "";
    if (!hidden.has(id) && isUninvited(id)) origin = newSince && isAfter(id, newSince) ? "New " : "Reopened ";

    if (channel.guild_id) {
      var guild = stores.guild && stores.guild.getGuild(channel.guild_id);
      return { name: channel.name || id, kind: guild ? guild.name : "Server channel" };
    }

    var people = peopleIn(channel).map(nameOf).filter(Boolean).join(", ");
    return {
      name: channel.name || people || "Chat " + id,
      kind: origin + (channel.type === 3 ? "Group DM" : origin ? "direct message" : "Direct message"),
    };
  }

  // The hidden list as text. The Vencord version of this plugin can read it.
  // The PIN and the switches are left out.
  function hiddenListAsText() {
    var names = {};
    (attempt("reading folder names", allFolders) || []).forEach(function (folder) {
      names[String(folder.folderId)] = folderName(folder);
    });
    return JSON.stringify(
      {
        app: "Chat Hider",
        format: 1,
        exported: new Date().toISOString(),
        chats: markedIds().map(function (id) {
          var info = describe(id);
          var entry = { id: id, name: info.name, kind: info.kind };
          var person = partnerOf(id);
          if (person) entry.account = person;
          return entry;
        }),
        accounts: Array.from(hiddenUsers).map(function (id) {
          return { id: id, name: nameOf(id) || "Account " + id };
        }),
        folders: Array.from(hiddenFolders).map(function (id) {
          return { id: id, name: names[id] || "Folder " + id };
        }),
      },
      null,
      2
    );
  }

  function exportList() {
    if (!markedIds().length && !hiddenUsers.size && !hiddenFolders.size) return toast("Nothing is hidden yet", "EyeIcon");
    var text = hiddenListAsText();
    function copy() {
      attempt("copying the list", function () {
        common.clipboard.setString(text);
        toast("Hidden list copied", "CopyIcon");
      });
    }
    var share = attempt("opening the share sheet", function () {
      return common.ReactNative.Share.share({ message: text });
    });
    // Without a share sheet, the clipboard does the job.
    if (!share || typeof share.then !== "function") return copy();
    share.then(undefined, copy);
  }

  // What a server bar row is made of: component and property names only.
  function outline(element, depth) {
    var props = element && element.props;
    if (!props || depth > 3) return typeof element;
    var type = element.type || {};
    var name = type.displayName || type.name || (type.type && type.type.name) || (type.render && type.render.name) || "?";
    var parts = Object.keys(props).map(function (key) {
      var value = props[key];
      if (key === "children") {
        return "children=[" + [].concat(value).slice(0, 4).map(function (child) {
          return outline(child, depth + 1);
        }).join(", ") + "]";
      }
      if (value && typeof value === "object" && (value.type === "folder" || value.type === "guild")) return key + "=" + value.type;
      return key + ":" + (Array.isArray(value) ? "array" : value === null ? "null" : typeof value);
    });
    return name + "{" + parts.join(" ") + "}";
  }

  function details() {
    var lines = ["Chat Hider " + VERSION];
    attempt("reading versions", function () {
      var info = vendetta.debug.getDebugInfo();
      lines.push("Discord " + info.discord.version + " (" + info.discord.build + "), Kettu " + info.vendetta.version);
      lines.push(info.os.name + " " + info.os.version);
    });
    lines.push("found " + JSON.stringify(status));
    lines.push("used " + JSON.stringify(seen));
    lines.push("muting in Discord: " + muteStatus());
    lines.push("folders: " + allFolders().length + ", hidden " + hiddenFolders.size + ", showing hidden: " + revealed);
    attempt("describing the server bar", function () {
      lines.push("top level: " + allNodes().length + ", without hidden: " + withoutHidden(allNodes()).length);
      lines.push("sections: " + JSON.stringify(bar.sections || null));
      if (!bar.draw) return;
      var shapes = {};
      (bar.sections || []).forEach(function (count, section) {
        for (var item = 0; item < Math.min(count, 60); item++) {
          var shape = section + " " + outline(bar.draw(section, item), 0);
          shapes[shape] = (shapes[shape] || 0) + 1;
        }
      });
      Object.keys(shapes).slice(0, 12).forEach(function (shape) {
        lines.push(shapes[shape] + "x section " + shape.slice(0, 400));
      });
    });
    return lines.join("\n");
  }

  function copyDetails() {
    attempt("copying details", function () {
      common.clipboard.setString(details());
      toast("Details copied", "CopyIcon");
    });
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

    var update = useUpdates();
    React.useEffect(function () {
      return function () {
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
      h(Row, { label: "Server list", subLabel: statusText(status.folderData, seen.folderData) }),
      h(Row, { label: "Server bar", subLabel: statusText(status.serverBar, seen.serverBar) }),
      h(Row, { label: "Folder menu", subLabel: statusText(status.folderMenu, seen.folderMenu) }),
      h(Row, { label: "Message search", subLabel: statusText(status.search, seen.search) }),
      h(Row, { label: "Search suggestions", subLabel: statusText(status.suggestions, seen.suggestions) }),
      h(Row, { label: "Long-press menu", subLabel: statusText(status.menu, seen.menu) }),
      h(Row, { label: "Slash commands", subLabel: statusText(status.commands, true) }),
      h(Row, { label: "Hiding Kettu", subLabel: statusText(status.settingsList, seen.settingsList) }),
      h(Row, { label: "Appearance switch", subLabel: statusText(status.appearance, storage.appearanceSeen) }),
      h(Row, { label: "PIN box", subLabel: statusText(pinParts(), true) }),
      h(Row, { label: "Badge totals", subLabel: statusText(status.totals, seen.totals) }),
      h(Row, { label: "Pings in the app", subLabel: statusText(status.pings, seen.pings) }),
      h(Row, { label: "Mentions lists", subLabel: statusText(status.mentionLists, seen.mentionLists) }),
      h(Row, { label: "Muting in Discord", subLabel: muteStatus() }),
      h(Row, { label: "Plugin version", subLabel: VERSION }),
      h(Row, {
        label: "Copy troubleshooting details",
        subLabel: "Paste them in a message if something does not hide. No names, chats or ids are included.",
        onPress: copyDetails,
      })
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
    // Hidden accounts without an open DM have no chat to list, so list the account.
    var listed = {};
    ids.forEach(function (id) {
      var person = partnerOf(id);
      if (person) listed[person] = true;
    });
    hiddenUsers.forEach(function (userId) {
      if (listed[userId]) return;
      rows.push(
        h(Row, {
          key: "user-" + userId,
          label: nameOf(userId) || "Account " + userId,
          subLabel: "Hidden account \u2022 tap to unhide",
          onPress: function () {
            unhideUser(userId);
          },
        })
      );
    });
    var count = rows.length;
    if (!count) {
      rows = h(Row, {
        label: "Nothing hidden yet",
        subLabel: "Send /hidechat inside a chat, or long-press a server channel and choose Hide Chat.",
      });
    }

    var folders = attempt("listing folders", allFolders) || [];
    var folderRows = folders.map(function (folder) {
      var servers = (folder.guildIds || []).length;
      return h(SwitchRow, {
        key: String(folder.folderId),
        label: folderName(folder),
        subLabel: servers + (servers === 1 ? " server" : " servers"),
        value: hiddenFolders.has(String(folder.folderId)),
        onValueChange: function (hide) {
          setFolderHidden(folder.folderId, hide);
        },
      });
    });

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
        { title: "Closed chats and ignored accounts" },
        h(Row, {
          label: closedAt ? "Hide them again" : "Hide them all",
          subLabel: closedAt
            ? "Done. Tap again to add chats you have closed or accounts you have ignored since."
            : "Adds every DM you have closed and every account you ignore to the hide list, so they stay away if they message you.",
          onPress: hideClosedAndIgnored,
        }),
        closedAt
          ? h(Row, {
              label: "Let closed chats come back",
              subLabel: "Hidden accounts stay in the list below.",
              onPress: allowClosed,
            })
          : null
      ),
      h(
        RowGroup,
        { title: "Notifications" },
        h(SwitchRow, {
          label: "Mute hidden chats in Discord",
          subLabel:
            "Hidden chats never ping you and leave every badge number. This also mutes them on your Discord account (on every device, and set to Nothing for server channels), so they stay quiet while the app is closed too. Unhiding a chat puts its old setting back.",
          value: muteOn(),
          onValueChange: setMuteInDiscord,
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
        }),
        h(SwitchRow, {
          label: "Hide hidden people from search",
          subLabel: "Does the same for everyone in your hidden DMs and hidden accounts, in servers too, and drops them from name suggestions.",
          value: !!storage.hidePeopleSearch,
          onValueChange: function (value) {
            storage.hidePeopleSearch = value;
            update();
          },
        })
      ),
      h(
        RowGroup,
        { title: "Kettu" },
        h(SwitchRow, {
          label: "Hide Kettu from settings",
          subLabel: storage.appearanceSeen
            ? "To undo it, go to Settings > Appearance, or send /showkettu in any chat."
            : "First open Settings > Appearance and check that Show Kettu in settings is at the bottom. That is how you bring Kettu back.",
          value: kettuHidden,
          disabled: !storage.appearanceSeen && !kettuHidden,
          onValueChange: setKettuHidden,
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
      folderRows.length ? h(RowGroup, { title: "Hide server folders" }, folderRows) : null,
      h(RowGroup, { title: "Hidden chats (" + count + ")" }, rows),
      h(
        RowGroup,
        { title: "Export" },
        h(Row, {
          label: "Export hidden list",
          subLabel: "Share or save your hidden chats, accounts and folders, for example for the Vencord version. It contains their names, but not your PIN.",
          onPress: exportList,
        })
      )
    );
  }

  // -------------------------------------------------------------- lifecycle

  function onLoad() {
    running = true;
    hidden = new Set(Array.isArray(storage.hidden) ? Array.from(storage.hidden) : []);
    newSince = storage.newSince || 0;
    closedAt = storage.closedAt || 0;
    openThen = new Set(Array.isArray(storage.openThen) ? Array.from(storage.openThen) : []);
    hiddenUsers = new Set(Array.isArray(storage.hiddenUsers) ? Array.from(storage.hiddenUsers) : []);
    partners = Object.assign({}, storage.partners);
    hiddenFolders = new Set(Array.isArray(storage.hiddenFolders) ? Array.from(storage.hiddenFolders) : []);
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
      relationship: findStore("RelationshipStore"),
      sortedGuild: findStore("SortedGuildStore"),
      guildRead: findStore("GuildReadStateStore"),
      guildSettings: findStore("UserGuildSettingsStore"),
      mentions: findStore("RecentMentionsStore"),
      inbox: findStore("NotificationCenterItemsStore"),
    };
    viewChannel = attempt("reading permissions", function () {
      return common.constants.Permissions.VIEW_CHANNEL;
    });
    if (viewChannel === undefined) viewChannel = BigInt(1024);

    attempt("DM list", patchDmList);
    attempt("channel list", patchChannelList);
    attempt("badges", patchBadges);
    attempt("badge totals", patchTotals);
    attempt("pings", patchPings);
    attempt("mention lists", patchMentionLists);
    attempt("muting in Discord", watchMutes);
    attempt("message search", patchSearch);
    attempt("search suggestions", patchSuggestions);
    attempt("new chats", watchChats);
    attempt("converting old settings", upgrade);
    attempt("commands", addCommands);
    attempt("long-press menu", patchMenu);

    attempt("server folders", patchFolders);
    attempt("Appearance page", patchAppearance);
    whenKettuIsReady(function () {
      if (!status.menu) attempt("long-press menu", patchMenu);
      attempt("settings list", patchSettingsList);
      // If an update broke the way back, Kettu stays visible.
      kettuHidden = !!storage.hideKettu && !!status.appearance && !!status.settingsList;
      notify();
    });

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
    scheduleMuteSync(8000);
  }

  function onUnload() {
    // Mutes stay as they are: Kettu also stops plugins to update them.
    running = false;
    if (muteTimer !== undefined) clearTimeout(muteTimer);
    kettuHidden = false;
    cleanups.forEach(function (undo) {
      attempt("cleanup", undo);
    });
    cleanups = [];
    lastLists = {};
    hiddenFolders.clear(); // only in memory, so the bar shows everything again
    refreshBar();
    refresh(Array.from(hidden)); // everything reappears once the hooks are gone
  }

  return { onLoad: onLoad, onUnload: onUnload, settings: Settings };
})()

import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  WAMessageStatus,
  WAMessageStubType,
  areJidsSameUser,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  isJidGroup,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { DATA_DIR, getConfig } from './config.js';
import { addEvent, countStrikes, delaySinceJoin, findDelete, saveDelete, saveJoin } from './db.js';
import { albumParentId, extractText, findSpam, isNewPost } from './filter.js';
import { pictureVersion, syncPictures } from './pictures.js';

const AUTH_DIR = path.join(DATA_DIR, 'auth');
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const ACTION_GAP_MS = 1500;
const KICK_MEMORY_MS = 10 * 60 * 1000;
const REFUSED_MAX_RETRIES = 2;
const DELETE_MAX_ATTEMPTS = 4;
const DELETE_RETRY_MS = 5000;
const RESEND_DELAY_MS = 8000;
const RESEND_GAP_MS = 5 * 60 * 1000;
const RESEND_MAX = 6;
const CATCH_UP_MS = 60 * 60 * 1000;
const BURST_MEMORY_MS = 15 * 60 * 1000;
const JOIN_STUBS = [
  WAMessageStubType.GROUP_PARTICIPANT_ADD,
  WAMessageStubType.GROUP_PARTICIPANT_INVITE,
  WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN,
];
const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' });

export const state = { status: 'starting', qr: null, me: null, groups: loadGroups() };

let sock;
let reconnectTimer;
let reconnectAttempt = 0;
let refusedRetries = 0;
let saveTimer;
let actionQueue = Promise.resolve();
let lastActionAt = 0;
const recentKicks = new Map();
const albums = new Map();
const bursts = new Map();
const resends = new Map();
const seenMessages = new Map();

export function log(msg, extra = {}, level = 'info') {
  const entry = { at: new Date().toISOString(), msg, level, ...extra };
  (level === 'error' ? console.error : console.log)(`[${entry.at}] [${level}] ${msg}`);
  try {
    addEvent(entry);
  } catch (e) {
    console.error(`Impossible d'écrire le log en base: ${e.message}`);
  }
}

function loadGroups() {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'))));
  } catch {
    return new Map();
  }
}

function saveGroupsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(`${GROUPS_FILE}.tmp`, JSON.stringify(Object.fromEntries(state.groups)));
      fs.renameSync(`${GROUPS_FILE}.tmp`, GROUPS_FILE);
    } catch (e) {
      log(`Erreur sauvegarde des groupes: ${e.message}`, {}, 'error');
    }
  }, 5000);
}

const userPart = (jid = '') => jid.split('@')[0].split(':')[0];
const digits = (s = '') => s.replace(/\D/g, '');
const idsOf = (p) => [p.id, p.lid, p.phoneNumber].filter(Boolean);

function findParticipant(meta, ids) {
  return meta?.participants?.find((p) => idsOf(p).some((x) => ids.some((id) => areJidsSameUser(x, id))));
}

function botParticipant(meta) {
  if (!state.me) return undefined;
  return findParticipant(meta, [state.me.id, state.me.lid].filter(Boolean));
}

export function listGroups() {
  const enabled = new Set(getConfig().enabledGroups);
  return [...state.groups.values()]
    .map((g) => ({
      id: g.id,
      subject: g.subject || g.id,
      size: g.participants?.length || 0,
      botAdmin: Boolean(botParticipant(g)?.admin),
      enabled: enabled.has(g.id),
      picture: pictureVersion(g.id),
    }))
    .sort((a, b) => a.subject.localeCompare(b.subject, 'fr'));
}

export async function refreshGroups() {
  if (!sock || state.status !== 'open') throw new Error("WhatsApp n'est pas connecté");
  const all = await sock.groupFetchAllParticipating();
  state.groups = new Map(Object.entries(all));
  saveGroupsSoon();
  syncPictures(() => (state.status === 'open' ? sock : null), [...state.groups.keys()], log).catch((e) =>
    log(`Erreur chargement des photos de groupe: ${e.message}`, {}, 'error'),
  );
}

function onGroupsUpsert(list) {
  for (const g of list) state.groups.set(g.id, g);
  saveGroupsSoon();
}

function onGroupsUpdate(list) {
  for (const u of list) {
    const g = state.groups.get(u.id);
    if (g) Object.assign(g, u);
  }
  saveGroupsSoon();
}

function onParticipantsUpdate({ id, participants, action }) {
  const g = state.groups.get(id);
  if (!g?.participants) return;
  for (const p of participants) {
    const i = g.participants.findIndex((x) => idsOf(p).some((a) => idsOf(x).some((b) => areJidsSameUser(a, b))));
    if (action === 'add' && i < 0) g.participants.push({ ...p, admin: p.admin ?? null });
    else if (action === 'remove' && i >= 0) g.participants.splice(i, 1);
    else if (action === 'promote' && i >= 0) g.participants[i].admin = 'admin';
    else if (action === 'demote' && i >= 0) g.participants[i].admin = null;
  }
  saveGroupsSoon();
}

async function getGroup(jid) {
  let meta = state.groups.get(jid);
  if (!meta) {
    meta = await sock.groupMetadata(jid);
    state.groups.set(jid, meta);
    saveGroupsSoon();
  }
  return meta;
}

function enqueueAction(fn) {
  const run = actionQueue.then(async () => {
    const wait = lastActionAt + ACTION_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      lastActionAt = Date.now();
    }
  });
  actionQueue = run.catch(() => {});
  return run;
}

function alreadySeen(key) {
  const now = Date.now();
  for (const [k, at] of seenMessages) {
    if (now - at <= CATCH_UP_MS) break;
    seenMessages.delete(k);
  }
  const k = `${key.remoteJid}|${key.id}`;
  if (seenMessages.has(k)) return true;
  seenMessages.set(k, now);
  return false;
}

// sendMessage resolves before WhatsApp accepts the delete. A refusal only shows up
// later as an ERROR status on our own message, see onMessagesUpdate.
async function deleteMessage(key, attempt = 1) {
  const messageId = generateMessageIDV2(sock.user?.id);
  saveDelete(messageId, key, attempt);
  await enqueueAction(() =>
    sock.sendMessage(key.remoteJid, { delete: key }, { messageId, useCachedGroupMetadata: attempt === 1 }),
  );
}

function onMessagesUpdate(updates) {
  for (const { key, update } of updates) {
    const pending = update.status === WAMessageStatus.ERROR && findDelete(key.id);
    if (!pending) continue;
    const group = state.groups.get(pending.key.remoteJid)?.subject || pending.key.remoteJid;
    const code = update.messageStubParameters?.[0] || 'inconnu';
    if (pending.attempt >= DELETE_MAX_ATTEMPTS) {
      log(`Suppression refusée par WhatsApp dans ${group} (code ${code}) après ${pending.attempt} essais, message encore visible`, {}, 'error');
      continue;
    }
    log(`Suppression refusée par WhatsApp dans ${group} (code ${code}), nouvel essai`, {}, 'warn');
    setTimeout(() => {
      deleteMessage(pending.key, pending.attempt + 1).catch((e) => log(`Erreur suppression dans ${group}: ${e.message}`, {}, 'error'));
    }, DELETE_RETRY_MS * pending.attempt);
  }
}

// A phone that cannot decrypt a delete asks for it again. Baileys would resend it without
// the admin revoke attribute, which WhatsApp rejects, and forgets it after 5 minutes.
// Withhold that resend and send a new delete: Baileys has just reset the group's
// sender key distribution, so this one reaches every member with the key.
function interceptDeleteResends(current) {
  const manager = current.messageRetryManager;
  if (!manager) return;
  const getRecent = manager.getRecentMessage.bind(manager);
  manager.getRecentMessage = (to, id) => (findDelete(id) ? undefined : getRecent(to, id));
}

async function onResendRequest({ id }) {
  const target = findDelete(id)?.key;
  if (target) scheduleResend(target);
  return undefined;
}

function scheduleResend(key) {
  const k = `${key.remoteJid}|${key.id}`;
  const r = resends.get(k) || { count: 0, lastAt: 0, timer: null };
  resends.set(k, r);
  if (r.timer || r.count >= RESEND_MAX) return;
  r.timer = setTimeout(
    () => {
      r.timer = null;
      if (state.status !== 'open') return;
      r.count += 1;
      r.lastAt = Date.now();
      const group = state.groups.get(key.remoteJid)?.subject || key.remoteJid;
      deleteMessage(key)
        .then(() => log(`Suppression renvoyée dans ${group}, des téléphones n'avaient pas pu la lire (envoi ${r.count})`))
        .catch((e) => log(`Erreur suppression dans ${group}: ${e.message}`, {}, 'error'));
    },
    Math.max(RESEND_DELAY_MS, r.lastAt + RESEND_GAP_MS - Date.now()),
  );
}

async function handleMessage(m) {
  const jid = m.key.remoteJid;
  if (!isJidGroup(jid) || m.key.fromMe || !m.message) return;
  const cfg = getConfig();
  if (!cfg.enabledGroups.includes(jid)) return;

  if (alreadySeen(m.key)) return;

  const album = trackAlbum(jid, m);
  if (album?.spam) {
    await deleteMessage(m.key);
    return;
  }

  const post = trackBurst(m, album, cfg);
  const text = extractText(m.message);
  const reason = text && findSpam(text, cfg);
  if (post && (await moderateFastJoin(post, cfg))) {
    // Already handled, and the author removed.
  } else if (reason) {
    if (post) post.done = true;
    await moderate(m, album, reason, cfg);
  }

  const burst = post && cfg.burst ? burstPosts(post, cfg) : [];
  for (const b of burst) b.done = true;
  for (const b of burst) {
    try {
      await moderate(b.m, b.album, `message dans ${cfg.burstGroups} groupes en moins de ${cfg.burstSeconds} s`, cfg, true);
    } catch (e) {
      log(`Erreur traitement message: ${e.message}`, {}, 'error');
    }
  }
}

async function moderateFastJoin(post, cfg) {
  const delay = delaySinceJoin(post.jid, post.users, post.sentAt);
  if (!cfg.fastJoin || post.done || delay === null || delay > cfg.fastJoinSeconds * 1000) return false;
  post.done = true;
  await moderate(post.m, post.album, `message ${Math.round(delay / 1000)} s après son arrivée`, cfg, true);
  return true;
}

// The arrival notice can reach the bot after the message it precedes, so posts already
// received are checked again.
async function handleJoin(m) {
  const jid = m.key.remoteJid;
  const cfg = getConfig();
  if (!cfg.enabledGroups.includes(jid)) return;
  const joined = (m.messageStubParameters || []).map((p) => JSON.parse(p));
  for (const p of joined) {
    const phone = idsOf(p).find((id) => id.endsWith('@s.whatsapp.net'));
    saveJoin(jid, userPart(p.id), phone ? userPart(phone) : null, Number(m.messageTimestamp) * 1000);
  }
  const users = new Set(joined.flatMap(idsOf).map(userPart));
  const early = [...bursts.values()].flatMap((a) => a.posts).filter((p) => p.jid === jid && p.users.some((u) => users.has(u)));
  for (const post of early) await moderateFastJoin(post, cfg);
}

// Kept per author across every watched group. Times are WhatsApp's own send times, so
// a message delivered late still counts at the moment it was posted.
function trackBurst(m, album, cfg) {
  if (!isNewPost(m.message) || album?.tracked) return null;
  const ids = [m.key.participant, m.key.participantAlt].filter(Boolean);
  if (isTrusted(m.key.remoteJid, ids, cfg)) return null;
  if (album) album.tracked = true;
  const now = Date.now();
  for (const [k, a] of bursts) if (now - a.at > BURST_MEMORY_MS) bursts.delete(k);
  const k = userPart(ids.find((id) => id.endsWith('@lid')) || ids[0]);
  let author = bursts.get(k);
  if (!author) bursts.set(k, (author = { posts: [], flagged: false }));
  author.at = now;
  author.posts = author.posts.filter((p) => now - p.seenAt <= BURST_MEMORY_MS);
  const post = { m, album, author, users: ids.map(userPart), jid: m.key.remoteJid, sentAt: Number(m.messageTimestamp) * 1000, seenAt: now, done: false };
  author.posts.push(post);
  return post;
}

function isTrusted(jid, ids, cfg) {
  const { parent, groups } = communityOf(jid);
  const found = [parent, ...groups].map((id) => findParticipant(state.groups.get(id), ids)).filter(Boolean);
  if (cfg.ignoreAdmins && found.some((p) => p.admin)) return true;
  const wl = cfg.whitelist.map(digits).filter(Boolean);
  return [...ids, ...found.flatMap(idsOf)].some((id) => wl.includes(digits(userPart(id))));
}

function burstPosts(post, cfg) {
  const { author } = post;
  if (author.flagged) return post.done ? [] : [post];
  const span = cfg.burstSeconds * 1000;
  for (const first of author.posts) {
    const inWindow = author.posts.filter((p) => p.sentAt >= first.sentAt && p.sentAt - first.sentAt <= span);
    if (new Set(inWindow.map((p) => p.jid)).size < cfg.burstGroups) continue;
    author.flagged = true;
    const pending = inWindow.filter((p) => !p.done);
    // Everything may already be gone through a text rule, the author still has to be removed.
    return pending.length ? pending : [post];
  }
  return [];
}

async function moderate(m, album, reason, cfg, forceKick = false) {
  const jid = m.key.remoteJid;
  const text = extractText(m.message);
  const sender = m.key.participant;
  const meta = await getGroup(jid);
  const p = findParticipant(meta, [sender]);
  const ids = [sender, m.key.participantAlt, ...(p ? idsOf(p) : [])].filter(Boolean);
  const phone = ids.find((id) => id.endsWith('@s.whatsapp.net'));
  const base = {
    type: 'spam',
    groupId: jid,
    group: meta?.subject || jid,
    sender: phone ? userPart(phone) : userPart(sender),
    name: m.pushName || '',
    reason,
    excerpt: text.slice(0, 200) || '(sans texte)',
  };

  const wl = cfg.whitelist.map(digits).filter(Boolean);
  if (ids.some((id) => wl.includes(digits(userPart(id))))) {
    log(`Ignoré (whitelist): ${base.sender} dans ${base.group}`, { ...base, outcome: 'whitelist' });
    return;
  }
  if (cfg.ignoreAdmins && p?.admin) {
    log(`Ignoré (admin): ${base.sender} dans ${base.group}`, { ...base, outcome: 'admin' });
    return;
  }
  if (!botParticipant(meta)?.admin) {
    log(`Spam détecté mais le bot n'est pas admin de ${base.group}`, { ...base, outcome: 'not-admin' }, 'warn');
    return;
  }

  await deleteMessage(m.key);
  let outcome = 'deleted';
  const albumDeleted = album ? await deleteAlbum(album, m.key) : 0;

  const scope = communityOf(jid);
  const kickKey = `${scope.parent || jid}|${userPart(sender)}`;
  const now = Date.now();
  for (const [k, at] of recentKicks) if (now - at > KICK_MEMORY_MS) recentKicks.delete(k);
  let kick = forceKick || cfg.action === 'kick';
  let strikes = 0;
  if (!kick && cfg.autoKick) {
    const since = new Date(now - cfg.autoKickMinutes * 60000).toISOString();
    strikes = countStrikes(scope.groups, base.sender, since) + 1;
    kick = strikes >= cfg.autoKickCount;
  }
  let label = 'Supprimé';
  if (kick && !recentKicks.has(kickKey)) {
    recentKicks.set(kickKey, now);
    const where = await kickMember(jid, sender, ids, scope);
    if (where) {
      outcome = 'kicked';
      label = `Supprimé et exclu ${where}${strikes ? ` (${strikes} messages en ${cfg.autoKickMinutes} min)` : ''}`;
    }
  }
  const extra = albumDeleted ? `, ${albumDeleted} autre${albumDeleted > 1 ? 's' : ''} média${albumDeleted > 1 ? 's' : ''} de l'album` : '';
  log(`${label}: ${base.sender} dans ${base.group} (${reason}${extra})`, {
    ...base,
    outcome,
  });
}

// An album arrives as one container message plus one message per photo, and only the
// captioned one carries text. Remember the members so the whole album can go once one is spam.
function trackAlbum(jid, m) {
  const parentId = m.message.albumMessage ? m.key.id : albumParentId(m.message);
  if (!parentId) return null;
  const now = Date.now();
  for (const [k, a] of albums) if (now - a.at > KICK_MEMORY_MS) albums.delete(k);
  const k = `${jid}|${parentId}`;
  let album = albums.get(k);
  if (!album) albums.set(k, (album = { at: now, keys: [], spam: false }));
  album.keys.push(m.key);
  return album;
}

async function deleteAlbum(album, spamKey) {
  album.spam = true;
  const rest = album.keys.filter((k) => k.id !== spamKey.id);
  album.keys = [];
  for (const key of rest) await deleteMessage(key);
  return rest.length;
}

function communityOf(jid) {
  const parent = state.groups.get(jid)?.linkedParent;
  if (!parent) return { parent: null, groups: [jid] };
  const groups = [...state.groups.values()].filter((g) => g.linkedParent === parent).map((g) => g.id);
  return { parent, groups: groups.includes(jid) ? groups : [...groups, jid] };
}

async function removeFrom(groupId, participant, community = false) {
  try {
    const res = await enqueueAction(() =>
      community
        ? sock.communityParticipantsUpdate(groupId, [participant], 'remove')
        : sock.groupParticipantsUpdate(groupId, [participant], 'remove'),
    );
    return res?.find((r) => r.status !== '200')?.status || null;
  } catch (e) {
    return e.message;
  }
}

// Removing from the community parent also drops the member from every linked group.
// The parent's participant list from WhatsApp can omit the bot even when it is a
// community admin, so always try it and fall back to each linked group on refusal.
async function kickMember(jid, sender, ids, scope) {
  const parent = scope.parent && state.groups.get(scope.parent);
  const name = parent?.subject || scope.parent;
  if (scope.parent) {
    const err = await removeFrom(scope.parent, sender, true);
    if (!err) return `de la communauté ${name}`;
    log(`Exclusion de la communauté ${name} refusée (${err}), exclusion groupe par groupe`, {}, 'warn');
  }
  let removed = 0;
  const errors = [];
  for (const id of scope.groups) {
    const g = state.groups.get(id);
    const member = id === jid ? { id: sender } : g && botParticipant(g)?.admin && findParticipant(g, ids);
    if (!member) continue;
    const err = await removeFrom(id, member.id);
    if (err) errors.push(`${g?.subject || id}: ${err}`);
    else removed += 1;
  }
  if (errors.length) log(`Exclusion incomplète de ${userPart(sender)}: ${errors.join(', ')}`, {}, 'warn');
  if (!removed) return null;
  return scope.parent ? `de ${removed} groupe${removed > 1 ? 's' : ''} de ${name}` : 'du groupe';
}

function scheduleReconnect(delayMs) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    start().catch((e) => {
      log(`Erreur démarrage: ${e.message}`, {}, 'error');
      scheduleReconnect(nextBackoff());
    });
  }, delayMs);
}

function nextBackoff() {
  reconnectAttempt += 1;
  return Math.min(3000 * 2 ** (reconnectAttempt - 1), 5 * 60 * 1000);
}

export async function start() {
  clearTimeout(reconnectTimer);
  state.status = 'connecting';
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestWaWebVersion().catch(() => ({}));

  const current = makeWASocket({
    auth,
    logger,
    ...(version ? { version } : {}),
    browser: Browsers.ubuntu('whatsapp-mod'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    cachedGroupMetadata: async (jid) => state.groups.get(jid),
    getMessage: onResendRequest,
  });
  sock = current;
  interceptDeleteResends(current);

  current.ev.on('creds.update', saveCreds);

  current.ev.on('connection.update', async (u) => {
    if (current !== sock) return;
    if (u.qr) {
      state.status = 'qr';
      state.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
      console.log(await QRCode.toString(u.qr, { type: 'terminal', small: true }));
    }
    if (u.connection === 'open') {
      reconnectAttempt = 0;
      refusedRetries = 0;
      state.status = 'open';
      state.qr = null;
      state.me = {
        id: jidNormalizedUser(current.user.id),
        lid: current.user.lid ? jidNormalizedUser(current.user.lid) : null,
        name: current.user.name || '',
      };
      log(`Connecté en tant que ${userPart(state.me.id)}`);
      if (!state.groups.size) log('Aucun groupe en mémoire, clique sur Actualiser pour charger la liste');
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      state.qr = null;
      if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden) {
        if (refusedRetries < REFUSED_MAX_RETRIES) {
          refusedRetries += 1;
          state.status = 'connecting';
          log(`Connexion fermée par WhatsApp (code ${code}), essai ${refusedRetries}/${REFUSED_MAX_RETRIES} dans 10 s`, {}, 'warn');
          scheduleReconnect(10000);
        } else {
          state.status = 'stopped';
          log(`Connexion fermée par WhatsApp (code ${code}), arrêt après ${REFUSED_MAX_RETRIES} essais`, {}, 'error');
        }
        return;
      }
      state.status = 'connecting';
      if (code === DisconnectReason.loggedOut) {
        log('Session fermée par WhatsApp, un nouveau QR va être généré', {}, 'warn');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        state.me = null;
        state.groups.clear();
        saveGroupsSoon();
        scheduleReconnect(1000);
      } else if (code === DisconnectReason.restartRequired) {
        scheduleReconnect(1000);
      } else {
        const delay = nextBackoff();
        log(`Connexion fermée (code ${code ?? 'inconnu'}), reconnexion dans ${Math.round(delay / 1000)} s`, {}, 'warn');
        scheduleReconnect(delay);
      }
    }
  });

  current.ev.on('messages.upsert', ({ messages, type }) => {
    for (const m of messages) {
      // 'append' carries what was sent while the bot was disconnected, plus older history.
      if (type !== 'notify' && Date.now() - Number(m.messageTimestamp) * 1000 > CATCH_UP_MS) continue;
      const handle = JOIN_STUBS.includes(m.messageStubType) ? handleJoin : handleMessage;
      handle(m).catch((e) => log(`Erreur traitement message: ${e.message}`, {}, 'error'));
    }
  });

  current.ev.on('messages.update', onMessagesUpdate);
  current.ev.on('groups.upsert', onGroupsUpsert);
  current.ev.on('groups.update', onGroupsUpdate);
  current.ev.on('group-participants.update', onParticipantsUpdate);
}

export async function reconnect() {
  if (state.status !== 'stopped') throw new Error('Le bot est déjà connecté ou en cours de connexion');
  reconnectAttempt = 0;
  refusedRetries = 0;
  await start();
}

export async function logout() {
  if (sock) await sock.logout();
}

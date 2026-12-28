'use strict'
// Bedwars opponent bots for YOUR OWN 1.8.9 server.
// Change HOST below to your server. 127.0.0.1 means the server is on this same PC.
const fs = require('fs')
const path = require('path')
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')

const CONFIG = {
  host: 'theinsanestudio.progamer.me', // your server from your log
  port: 33836,
  version: '1.8.9',
  auth: 'offline', // 'offline' for offline-mode own server, 'microsoft' only with real accounts you own
  leader: 'omarrefat7815', // you, the human opponent / commander
  botNames: ['Omar445245', 'Omar183491', 'Omar966968'],
  joinCommand: '', // optional, e.g. '/bw join arena1' on YOUR server. Empty = you start/teleport the game
  botPassword: '', // optional, only if YOUR server has an auth plugin. Empty = none
  viewDistance: 3, // chunks per bot, 6 was too much chunk loading for 3 bots
  connectionGapMs: 9000 // Bukkit throttles joins from the same IP, space every attempt
}
const ROLES = ['defender', 'rusher', 'support']
const CAL_FILE = path.join(__dirname, 'map-calibration.json')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const jitter = (base, spread) => base + Math.random() * spread
const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
const toVec = o => o ? new Vec3(o.x, o.y, o.z) : null
const toObj = v => v ? { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) } : null
const dist2d = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)

// Shared team brain. Bots share what one of them actually saw, they do not all scan everything.
const team = {
  cal: {}, // taught points: shop, upgrades, gen, bed, enemyBed, diamond, bridgeTo
  auto: {}, // detected points: base, bed, enemyBed, shop, upgrades, gen, diamond, emerald
  claimedDrops: {},
  gameStartedAt: 0,
  bedBroken: false,
  enemyBedBroken: false,
  lastEnemySeen: null, // {username, pos, at}
  state: {}
}
try { team.cal = JSON.parse(fs.readFileSync(CAL_FILE, 'utf8')) } catch {}
const saveCal = () => { try { fs.writeFileSync(CAL_FILE, JSON.stringify(team.cal, null, 2)) } catch {} }
const point = key => toVec(team.cal[key] || team.auto[key])

let lastTick = Date.now()
setInterval(() => {
  const now = Date.now()
  const drift = now - lastTick - 1000
  if (drift > 500) console.log('[LAG] Node stalled', drift, 'ms, PC or pathfinding overloaded')
  lastTick = now
}, 1000)

// All 3 bots share your home IP, and Bukkit/Spigot/Paper throttle joins per IP.
// Every connection attempt, first join or reconnect, goes through this one queue
// so the bots stop throttling each other in a loop.
let nextConnectionAt = 0
function scheduleConnection(label, fn, delayMs) {
  const now = Date.now()
  const at = Math.max(now + delayMs, nextConnectionAt)
  nextConnectionAt = at + CONFIG.connectionGapMs
  const wait = at - now
  if (wait > 1000) console.log('[JOIN]', label, 'connecting in', Math.ceil(wait / 1000), 's, spacing joins from same IP')
  setTimeout(fn, wait)
}

function createBotInstance(username, index) {
  const role = ROLES[index]
  let bot = null
  let mode = 'idle' // idle | bedwars | fight | stopped
  let phase = 'lobby' // lobby | waiting | playing | ended
  let busy = false
  let dead = false
  let movements = null
  let targetUsername = null
  let fightSession = 0 // increment to cancel an old fight loop cleanly
  let defended = false
  let diamondDone = false
  let rushCount = 0
  let lastShopFailAt = 0
  let lastDiscoverAt = 0
  let lastIdleLogAt = 0
  let actionNotBefore = 0
  let reconnectDelay = 5000
  let sentJoin = false
  let sentAuth = false

  const log = (...a) => console.log(`[${username}/${role}]`, ...a)
  const items = () => bot ? bot.inventory.items() : []
  const countName = name => items().filter(i => i.name === name).reduce((s, i) => s + i.count, 0)
  const countMatch = re => items().filter(i => re.test(i.name)).reduce((s, i) => s + i.count, 0)
  const hasMatch = re => items().some(i => re.test(i.name))
  const resources = () => ({
    iron: countName('iron_ingot'),
    gold: countName('gold_ingot'),
    diamond: countName('diamond'),
    emerald: countName('emerald'),
    wool: countName('wool'), // 1.8.9: wool is just 'wool' with a colour value, not red_wool
    blocks: countName('wool') + countName('planks') + countName('end_stone') +
      countName('hardened_clay') + countName('stained_hardened_clay') + countName('glass') + countName('obsidian')
  })
  const tierOf = name => name.startsWith('diamond') ? 5 : name.startsWith('iron') ? 4 :
    name.startsWith('stone') || name.startsWith('chainmail') ? 3 :
    name.startsWith('golden') ? 2 : name.startsWith('wooden') || name.startsWith('leather') ? 1 : 0
  const bestTier = re => items().filter(i => re.test(i.name)).reduce((m, i) => Math.max(m, tierOf(i.name)), 0)
  const loadout = () => {
    const r = resources()
    return {
      ...r,
      sword: bestTier(/_sword$/),
      pick: bestTier(/_pickaxe$/),
      axe: bestTier(/_axe$/),
      shears: hasMatch(/^shears$/),
      armor: items().filter(i => /_(helmet|chestplate|leggings|boots)$/.test(i.name)).length,
      armorTier: bestTier(/_(helmet|chestplate|leggings|boots)$/),
      gapple: countName('golden_apple'),
      tnt: countName('tnt'),
      fireball: countName('fire_charge')
    }
  }
  // First rush should not be naked, and later rushes should be upgraded. That is the grind loop.
  const readyFirstRush = () => {
    const l = loadout()
    if (role === 'rusher') return l.wool >= 32 && l.sword >= 3
    if (role === 'support') return l.wool >= 32 && l.sword >= 3
    return l.blocks >= 24 && l.sword >= 3 // defender
  }
  const readyUpgradedRush = () => {
    const l = loadout()
    return l.wool >= 64 && l.sword >= 4 && l.pick >= 3 && l.armor >= 2 && (l.gapple >= 1 || l.tnt >= 1 || l.fireball >= 1)
  }

  team.state[username] = () => ({
    name: username, role, phase, mode, rushCount,
    pos: bot?.entity ? toObj(bot.entity.position) : null,
    health: bot?.health ?? null,
    loadout: bot ? loadout() : {}
  })

  function wrapAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2
    while (a < -Math.PI) a += Math.PI * 2
    return a
  }
  async function lookToward(pos, maxTurn = 0.5, err = 0) {
    if (!bot?.entity || !pos) return
    const eye = bot.entity.position.offset(0, 1.62, 0)
    const dx = pos.x - eye.x
    const dy = pos.y - eye.y
    const dz = pos.z - eye.z
    const ground = Math.hypot(dx, dz)
    let yaw = Math.atan2(-dx, -dz)
    let pitch = Math.atan2(dy, ground)
    if (err) {
      yaw += (Math.random() - 0.5) * err
      pitch += (Math.random() - 0.5) * err * 0.6
    }
    const dyaw = clamp(wrapAngle(yaw - bot.entity.yaw), -maxTurn, maxTurn)
    const dpitch = clamp(pitch - bot.entity.pitch, -maxTurn * 0.7, maxTurn * 0.7)
    try { await bot.look(bot.entity.yaw + dyaw, clamp(bot.entity.pitch + dpitch, -1.45, 1.45), false) } catch {}
  }
  async function lookExact(pos) {
    try { await bot.lookAt(pos, true) } catch { await lookToward(pos, 1.2) }
  }
  function ensureMovements() {
    if (!movements) {
      movements = new Movements(bot)
      movements.canDig = false // never grief the map to reach someone
      movements.allowSprinting = true
      movements.allowParkour = true
      movements.canOpenDoors = true
      try { movements.allow1by1towers = true } catch {}
      try { movements.allowFreeMotion = false } catch {}
      try {
        movements.scafoldingBlocks = ['wool', 'planks', 'end_stone', 'hardened_clay',
          'stained_hardened_clay', 'glass', 'cobblestone', 'dirt', 'stone', 'netherrack']
          .map(n => bot.registry.itemsByName[n]?.id).filter(id => id !== undefined)
      } catch {}
      try { movements.maxDropDown = 4 } catch {}
    }
    bot.pathfinder.setMovements(movements)
  }
  async function goto(pos, range = 1, timeout = 9000) {
    if (!pos || !bot?.entity) return false
    try {
      ensureMovements()
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, range)),
        sleep(timeout).then(() => { try { bot.pathfinder.setGoal(null) } catch {}; throw new Error('goto timeout') })
      ])
      return bot.entity.position.distanceTo(pos) <= range + 1.5
    } catch { return false }
  }
  function solidAt(pos) {
    const b = bot.blockAt(pos.floored())
    return !!b && b.name !== 'air' && b.name !== 'water' && b.name !== 'lava'
  }
  function voidAhead(dir) {
    const ahead = bot.entity.position.plus(dir)
    return !solidAt(ahead.offset(0, -1, 0)) && !solidAt(ahead.offset(0, -2, 0))
  }
  async function walkTo(pos, seconds = 5, stopDist = 1.2, avoidVoid = true) {
    const end = Date.now() + seconds * 1000
    while (Date.now() < end && bot?.entity && !dead && mode !== 'stopped') {
      const d = bot.entity.position.distanceTo(pos)
      if (d < stopDist) break
      await lookToward(pos.offset(0, 0.4, 0), 0.5)
      const dir = pos.minus(bot.entity.position); dir.y = 0
      if (dir.norm() > 0) dir.normalize()
      if (avoidVoid && voidAhead(dir)) break
      const stepAhead = bot.entity.position.plus(dir)
      const oneBlockStep = solidAt(stepAhead) && !solidAt(stepAhead.offset(0, 1, 0))
      bot.setControlState('forward', true)
      bot.setControlState('sprint', d > 4)
      bot.setControlState('jump', !!bot.entity.isCollidedHorizontally || (oneBlockStep && bot.entity.onGround))
      await sleep(100)
    }
    try { bot.clearControlStates() } catch {}
    return bot?.entity ? bot.entity.position.distanceTo(pos) : 999
  }
  // Move to an exact point while facing a fixed yaw. Used for bridge alignment.
  async function moveExact(target, yaw, timeout = 1600, sneak = true) {
    const end = Date.now() + timeout
    try { await bot.look(yaw, bot.entity.pitch, false) } catch {}
    while (Date.now() < end && bot?.entity && !dead) {
      const delta = target.minus(bot.entity.position); delta.y = 0
      if (delta.norm() < 0.16) break
      delta.normalize()
      const forward = new Vec3(-Math.sin(yaw), 0, Math.cos(yaw))
      const right = new Vec3(-Math.cos(yaw), 0, -Math.sin(yaw))
      const f = delta.dot(forward)
      const r = delta.dot(right)
      bot.setControlState('sneak', sneak)
      bot.setControlState('forward', f > 0.25)
      bot.setControlState('back', f < -0.25)
      bot.setControlState('right', r > 0.25)
      bot.setControlState('left', r < -0.25)
      bot.setControlState('sprint', false)
      await sleep(70)
    }
    for (const c of ['forward', 'back', 'left', 'right']) bot.setControlState(c, false)
  }

  // Pillar straight up with blocks until roughly level with the target.
  // Calculates blocks needed first, refuses if we do not have enough.
  async function pillarUpTo(targetY, session = fightSession) {
    if (!bot?.entity) return false
    const need = Math.ceil(targetY - bot.entity.position.y)
    if (need <= 0) return true
    if (need > 16) { log('Pillar: target', need, 'blocks up, too high'); return false }
    if (resources().blocks < need) {
      log('Pillar: need', need, 'blocks, only have', resources().blocks)
      return false
    }
    log('Pillaring up', need, 'blocks, have', resources().blocks)
    try { bot.pathfinder.setGoal(null) } catch {}
    bot.clearControlStates()
    const centre = new Vec3(Math.floor(bot.entity.position.x) + 0.5, bot.entity.position.y, Math.floor(bot.entity.position.z) + 0.5)
    await moveExact(centre, bot.entity.yaw, 900, false)
    let fails = 0
    for (let i = 0; i < need + 4 && session === fightSession && !dead && bot.health > 0; i++) {
      if (bot.entity.position.y >= targetY - 0.4) break
      if (!bot.entity.onGround) { await sleep(120); continue }
      if (!await equipBlock()) break
      const startY = bot.entity.position.y
      const belowPos = new Vec3(Math.floor(bot.entity.position.x), Math.floor(startY) - 1, Math.floor(bot.entity.position.z))
      const below = bot.blockAt(belowPos)
      if (!below || below.name === 'air') { log('Pillar: nothing solid below me'); break }
      try { await bot.look(bot.entity.yaw, -1.5, false) } catch {}
      bot.setControlState('jump', true)
      await sleep(320)
      try { await bot.placeBlock(below, new Vec3(0, 1, 0)) } catch {}
      bot.setControlState('jump', false)
      const waitEnd = Date.now() + 800
      while (Date.now() < waitEnd && bot.entity.position.y < startY + 0.8) await sleep(60)
      if (bot.entity.position.y >= startY + 0.8) {
        fails = 0
        await sleep(jitter(120, 160)) // human-ish place rhythm, not instant scaffold
      } else if (++fails >= 3) {
        log('Pillar: stuck at y', Math.floor(bot.entity.position.y), 'target y', Math.floor(targetY))
        break
      }
    }
    try { bot.clearControlStates() } catch {}
    await equipBest()
    const ok = bot.entity.position.y >= targetY - 1.2
    log('Pillar done, level enough?', ok, 'my y', Math.floor(bot.entity.position.y), 'target y', Math.floor(targetY), 'blocks left', resources().blocks)
    return ok
  }

  // Real pathfinding chase: around walls, up stairs, ladders, parkour,
  // and scaffolding/pillaring when the path needs blocks.
  async function chaseWithPathfinder(t, session = fightSession, seconds = 6) {
    if (!t || !bot?.entity) return false
    ensureMovements()
    bot.clearControlStates()
    const dy = Math.round(t.position.y - bot.entity.position.y)
    log('Pathfinding to', t.username, 'dist', Math.round(t.position.distanceTo(bot.entity.position)), 'dy', dy, 'blocks', resources().blocks)
    try { bot.pathfinder.setGoal(new goals.GoalFollow(t, 2), true) } catch { return false }
    const end = Date.now() + seconds * 1000
    let samplePos = bot.entity.position.clone()
    let sampleAt = Date.now()
    let reached = false
    while (Date.now() < end && session === fightSession && !dead && bot.health > 0) {
      const cur = bot.players[t.username]?.entity || t
      const d = cur.position.distanceTo(bot.entity.position)
      const heightDiff = Math.abs(cur.position.y - bot.entity.position.y)
      if (d <= 3.2 && heightDiff <= 1.6) { reached = true; break }
      if (Date.now() - sampleAt > 1400) {
        const moved = bot.entity.position.distanceTo(samplePos)
        samplePos = bot.entity.position.clone(); sampleAt = Date.now()
        if (moved < 0.3 && d > 3.5) { log('Pathfind stuck, recovering another way'); break }
      }
      await sleep(120)
    }
    try { bot.pathfinder.setGoal(null) } catch {}
    try { bot.clearControlStates() } catch {}
    await equipBest()
    return reached
  }

  function canSee(entity) {
    try {
      const eye = bot.entity.position.offset(0, 1.62, 0)
      const target = entity.position.offset(0, 1.1, 0)
      const dir = target.minus(eye)
      const dist = dir.norm(); dir.normalize()
      return !bot.world.raycast(eye, dir, Math.max(0, dist - 0.4))
    } catch { return true }
  }
  const isNpcLike = e => /shop|upgrade|npc|store/i.test(e.username || e.name || '')
  function isEnemy(e) {
    if (!e || e.type !== 'player' || !e.username || !e.position) return false
    if (CONFIG.botNames.includes(e.username) || isNpcLike(e)) return false
    if (!bot.players[e.username]) return false // tab-list player, not a fake NPC entity
    return phase === 'playing' || mode === 'fight' || e.username === targetUsername
  }
  function findEnemy(range = 32, needSee = false) {
    if (!bot?.entity) return null
    let best = null
    let bestD = range
    for (const e of Object.values(bot.entities)) {
      if (!isEnemy(e)) continue
      const d = e.position.distanceTo(bot.entity.position)
      if (d >= bestD) continue
      if (needSee && d > 4 && !canSee(e)) continue
      // You are the main opponent, prefer you over a random spectator.
      const score = e.username === CONFIG.leader ? d - 6 : d
      if (!best || score < bestD) { best = e; bestD = score }
    }
    if (best && canSee(best)) {
      team.lastEnemySeen = { username: best.username, pos: toObj(best.position), at: Date.now() }
    }
    return best
  }

  const leaderEntity = () => bot?.players?.[CONFIG.leader]?.entity || null
  const leaderDist = () => {
    const e = leaderEntity()
    return e && bot?.entity ? e.position.distanceTo(bot.entity.position) : 999
  }
  function nearestDrop(maxDist = 18) {
    if (!bot?.entity) return null
    let best = null
    let bestD = maxDist
    for (const e of Object.values(bot.entities)) {
      if (!e.position || e.name !== 'item') continue
      if (team.claimedDrops[e.id] && team.claimedDrops[e.id] !== username) continue
      const d = e.position.distanceTo(bot.entity.position)
      if (d < bestD) { best = e; bestD = d }
    }
    return best
  }
  async function collectDrops(seconds = 7) {
    const end = Date.now() + seconds * 1000
    while (Date.now() < end && mode === 'bedwars' && phase === 'playing' && !dead) {
      if (leaderDist() < 16) return
      const drop = nearestDrop()
      if (!drop) { await sleep(jitter(350, 350)); continue }
      team.claimedDrops[drop.id] = username
      const before = resources().iron + resources().gold + resources().diamond + resources().emerald
      await walkTo(drop.position, 3, 0.7)
      if (bot.entity.position.distanceTo(drop.position) > 2.5) await goto(drop.position, 1, 4000)
      await sleep(jitter(200, 250))
      delete team.claimedDrops[drop.id]
      const after = resources().iron + resources().gold + resources().diamond + resources().emerald
      if (after > before && !team.auto.gen && drop.position.distanceTo(point('bed') || bot.entity.position) < 20) {
        team.auto.gen = toObj(drop.position)
        log('Generator looks like it is at', team.auto.gen)
      }
    }
  }

  function npcCandidates() {
    if (!bot?.entity) return []
    const base = point('bed') || point('base') || bot.entity.position
    return Object.values(bot.entities)
      .filter(e => e.position && e !== bot.entity && e.position.distanceTo(bot.entity.position) < 40)
      .filter(e => !CONFIG.botNames.includes(e.username) && e.username !== CONFIG.leader)
      .filter(e => !['item', 'armor_stand', 'xp_orb', 'arrow', 'item_frame', 'falling_block'].includes(e.name))
      .filter(e => e.name === 'villager' || isNpcLike(e) || (e.type === 'player' && !bot.players[e.username]))
      .sort((a, b) => a.position.distanceTo(base) - b.position.distanceTo(base))
  }
  function discoverMap() {
    if (!bot?.entity || phase !== 'playing') return
    if (!team.auto.base) team.auto.base = toObj(bot.entity.position)
    if (index !== 0) return // defender scans, rusher/support share the result
    if (Date.now() - lastDiscoverAt < 20000) return
    lastDiscoverAt = Date.now()

    // Beds in 1.8.9 are block name 'bed'. Cluster the two halves.
    try {
      const beds = bot.findBlocks({ matching: b => b.name === 'bed', maxDistance: 48, count: 12 }) || []
      const clusters = []
      for (const p of beds) {
        const c = clusters.find(c => c.distanceTo(p) < 3)
        if (!c) clusters.push(p)
      }
      if (clusters.length) {
        const base = point('base') || bot.entity.position
        clusters.sort((a, b) => a.distanceTo(base) - b.distanceTo(base))
        if (!team.cal.bed && JSON.stringify(team.auto.bed) !== JSON.stringify(toObj(clusters[0]))) {
          team.auto.bed = toObj(clusters[0]); log('Map: own bed at', team.auto.bed)
        }
        const far = clusters[clusters.length - 1]
        if (clusters.length > 1 && far.distanceTo(clusters[0]) > 20 &&
            JSON.stringify(team.auto.enemyBed) !== JSON.stringify(toObj(far))) {
          team.auto.enemyBed = toObj(far); log('Map: enemy bed at', team.auto.enemyBed)
        }
      }
    } catch (e) { log('Bed scan error', e.message) }

    const npcs = npcCandidates()
    if (npcs.length && index === 0) {
      log('Map: NPCs near base:', npcs.slice(0, 6).map(e =>
        `${e.username || e.name}/${e.type}@${Math.floor(e.position.x)},${Math.floor(e.position.y)},${Math.floor(e.position.z)}`).join(' '))
      if (!team.auto.shop && !team.cal.shop) team.auto.shop = toObj(npcs[0].position)
      if (npcs[1] && !team.auto.upgrades && !team.cal.upgrades) team.auto.upgrades = toObj(npcs[1].position)
    }
    const drop = nearestDrop(14)
    if (drop && !team.auto.gen) team.auto.gen = toObj(drop.position)
  }
  function rushTarget() {
    const taught = point('bridgeTo') || point('enemyBed')
    if (taught) return taught
    const enemyBed = point('enemyBed')
    if (enemyBed) return enemyBed
    const bed = point('bed')
    if (bed && Math.hypot(bed.x, bed.z) > 12) return new Vec3(-bed.x, bed.y, -bed.z) // mirrored island through map centre
    const seen = team.lastEnemySeen
    if (seen && Date.now() - seen.at < 120000 && bed && dist2d(toVec(seen.pos), bed) > 25) return toVec(seen.pos)
    return null
  }
  function diamondTarget() {
    const taught = point('diamond')
    if (taught) return taught
    const bed = point('bed')
    if (!bed) return null
    // Side island is usually the own-bed position rotated 90 degrees around centre.
    return new Vec3(Math.round((bed.x - bed.z) / 2), bed.y, Math.round((bed.z + bed.x) / 2))
  }

  const itemText = it => {
    let lore = ''
    let name = ''
    try { lore = (it?.nbt?.value?.display?.value?.Lore?.value?.value || []).join(' ') } catch {}
    try { name = it?.nbt?.value?.display?.value?.Name?.value || '' } catch {}
    return `${it?.name || ''} ${it?.customName || ''} ${name} ${lore}`.replace(/§./g, '').toLowerCase()
  }
  const parseCost = it => {
    const m = itemText(it).match(/(\d+)\s*(iron|gold|diamond|emerald)/)
    return m ? { n: parseInt(m[1]), res: m[2] } : null
  }
  const canAffordItem = it => { const c = parseCost(it); return !c || resources()[c.res] >= c.n }

  async function openNpc(kind) {
    // kind: 'shop' or 'upgrades'. Identify by window title, remember the other NPC.
    let candidates = npcCandidates()
    const known = point(kind)
    if (known) candidates.sort((a, b) => a.position.distanceTo(known) - b.position.distanceTo(known))
    if (!candidates.length && known) {
      await goto(known, 2, 7000)
      candidates = npcCandidates()
    }
    if (!candidates.length) { log('No', kind, 'NPC found. Nearby:', Object.values(bot.entities).filter(e => e.position && e.name !== 'item').map(e => e.username || e.name).slice(0, 10).join(',')); return false }
    for (const startNpc of candidates.slice(0, 3)) {
      let npc = bot.entities[startNpc.id] || startNpc
      log('Going to', kind, 'NPC', npc.username || npc.name, 'at', toObj(npc.position))
      await walkTo(npc.position, 6, 2.2)
      npc = bot.entities[npc.id] || npc
      if (npc.position.distanceTo(bot.entity.position) > 3.5) await goto(npc.position, 2, 6000)
      npc = bot.entities[npc.id] || npc
      for (let attempt = 0; attempt < 3 && !bot.currentWindow; attempt++) {
        await lookExact(npc.position.offset(0, 1.5, 0))
        try { await bot.activateEntity(npc) } catch {}
        await sleep(jitter(700, 350))
      }
      if (!bot.currentWindow) continue
      const title = JSON.stringify(bot.currentWindow.title || '').replace(/§./g, '')
      const isUpgrades = /upgrade/i.test(title)
      const isShop = /shop|store|buy|item/i.test(title) || !isUpgrades
      log('NPC window title:', title.slice(0, 160))
      log('Window items:', bot.currentWindow.slots.filter(Boolean).map(it =>
        it.name + (parseCost(it) ? `(${parseCost(it).n}${parseCost(it).res})` : '')).slice(0, 36).join(','))
      if (kind === 'shop' && isUpgrades) {
        team.auto.upgrades = toObj(npc.position)
        try { bot.closeWindow(bot.currentWindow) } catch {}
        await sleep(400); continue
      }
      if (kind === 'upgrades' && !isUpgrades && isShop) {
        team.auto.shop = toObj(npc.position)
        try { bot.closeWindow(bot.currentWindow) } catch {}
        await sleep(400); continue
      }
      team.auto[kind] = toObj(npc.position)
      return true
    }
    return false
  }
  async function clickCategory(keys) {
    if (!bot.currentWindow) return false
    const slot = bot.currentWindow.slots.find(it => it && !parseCost(it) && keys.some(k => itemText(it).includes(k)))
    if (!slot) return false
    try { await bot.clickWindow(slot.slot, 0, 0) } catch { return false }
    await sleep(jitter(550, 350))
    return true
  }
  async function goBackInShop() {
    if (!bot.currentWindow) return
    const slot = bot.currentWindow.slots.find(it => it && /back|return/.test(itemText(it)))
    if (slot) { try { await bot.clickWindow(slot.slot, 0, 0) } catch {}; await sleep(jitter(450, 300)) }
  }
  // want: {key, match(item)->bool, category:[words], cap:()=>bool done, maxClicks}
  async function buyWant(want) {
    let bought = 0
    for (let tries = 0; tries < (want.maxClicks || 4) && bot.currentWindow && !want.done(); tries++) {
      let slot = bot.currentWindow.slots.find(it => it && want.match(it) && parseCost(it))
      if (!slot) {
        if (await clickCategory(want.category)) {
          slot = bot.currentWindow?.slots.find(it => it && want.match(it) && parseCost(it))
        }
      }
      if (!slot) break
      if (!canAffordItem(slot)) { log('Cannot afford yet:', slot.name, parseCost(slot), 'have', resources()); break }
      const beforeText = JSON.stringify(loadout())
      const beforeRes = resources().iron + resources().gold * 10
      try { await bot.clickWindow(slot.slot, 0, 0) } catch { break }
      await sleep(jitter(420, 380))
      const afterRes = resources().iron + resources().gold * 10
      if (JSON.stringify(loadout()) === beforeText && afterRes >= beforeRes) {
        log('Clicked but got nothing:', slot.name, itemText(slot).slice(0, 120))
        break
      }
      bought++
      log('Bought:', slot.name, 'loadout', JSON.stringify(loadout()))
    }
    await goBackInShop()
    return bought
  }
  function shopWants() {
    const l = loadout()
    const wants = []
    const add = (key, match, category, done, maxClicks = 4, estIron = 0, estGold = 0) =>
      wants.push({ key, match, category, done, maxClicks, estIron, estGold })
    const woolCap = role === 'rusher' ? 96 : role === 'support' ? 64 : 32
    add('wool', it => it.name === 'wool', ['block'], () => loadout().wool >= woolCap, 8, 4, 0)
    if (role === 'defender') {
      add('end_stone', it => /end_?stone/.test(it.name), ['block'], () => countName('end_stone') >= 24, 3, 24, 0)
      add('planks', it => it.name === 'planks' || /planks|wood/.test(itemText(it)), ['block'], () => countName('planks') >= 32, 3, 0, 4)
    }
    if (l.sword < 3) add('stone_sword', it => it.name === 'stone_sword', ['melee', 'combat', 'sword'], () => loadout().sword >= 3, 2, 10, 0)
    if (!l.shears) add('shears', it => it.name === 'shears', ['tool'], () => loadout().shears, 2, 20, 0)
    if (l.pick < 1) add('pickaxe', it => /wooden_pickaxe/.test(it.name), ['tool'], () => loadout().pick >= 1, 2, 10, 0)
    if (l.axe < 1) add('axe', it => /wooden_axe/.test(it.name), ['tool'], () => loadout().axe >= 1, 2, 10, 0)
    if (l.armor < 2) add('chain_armor', it => /chainmail_(boots|leggings)/.test(it.name) || /chainmail armor/.test(itemText(it)), ['armor', 'armour'], () => loadout().armor >= 2, 2, 40, 0)
    // After tools and blocks: keep grinding for the upgraded loadout.
    if (l.pick >= 1 && l.pick < 3) add('better_pickaxe', it => /(stone|iron)_pickaxe/.test(it.name), ['tool'], () => loadout().pick >= 3, 2, 20, 0)
    if (l.axe >= 1 && l.axe < 3) add('better_axe', it => /(stone|iron)_axe/.test(it.name), ['tool'], () => loadout().axe >= 3, 2, 20, 0)
    if (l.sword >= 3 && l.sword < 4) add('iron_sword', it => it.name === 'iron_sword', ['melee', 'combat', 'sword'], () => loadout().sword >= 4, 2, 0, 7)
    if (l.armor >= 2 && l.armorTier < 4) add('iron_armor', it => /iron_(boots|leggings)/.test(it.name) || /iron armor/.test(itemText(it)), ['armor', 'armour'], () => loadout().armorTier >= 4, 2, 0, 12)
    if (l.gapple < 1) add('golden_apple', it => it.name === 'golden_apple', ['utility', 'consumable'], () => loadout().gapple >= 1, 2, 0, 3)
    if (role !== 'defender' && l.tnt < 1) add('tnt', it => it.name === 'tnt', ['utility'], () => loadout().tnt >= 1, 2, 0, 4)
    if (role === 'rusher' && l.fireball < 1) add('fireball', it => it.name === 'fire_charge' || /fireball/.test(itemText(it)), ['utility'], () => loadout().fireball >= 1, 2, 40, 0)
    return wants
  }
  function nextWantAffordable() {
    const r = resources()
    return shopWants().some(w => !w.done() && r.iron >= w.estIron && r.gold >= w.estGold && (w.estIron > 0 || w.estGold > 0))
  }
  async function shop() {
    if (!await openNpc('shop')) { lastShopFailAt = Date.now(); return false }
    let totalBought = 0
    for (const want of shopWants()) {
      if (!bot.currentWindow || want.done()) continue
      totalBought += await buyWant(want)
    }
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
    await equipBest()
    log('Shop done, bought', totalBought, 'loadout', JSON.stringify(loadout()))
    if (!totalBought) lastShopFailAt = Date.now()
    return totalBought > 0
  }
  async function upgrades() {
    if (resources().diamond < 2) return false
    if (!await openNpc('upgrades')) return false
    const priority = [/sharpness/, /protection/, /iron forge|forge/, /trap/, /heal pool/, /miner fatigue/]
    let bought = 0
    for (const re of priority) {
      if (!bot.currentWindow) break
      const slot = bot.currentWindow.slots.find(it => it && re.test(itemText(it)) && canAffordItem(it))
      if (!slot) continue
      const before = resources().diamond
      try { await bot.clickWindow(slot.slot, 0, 0) } catch { continue }
      await sleep(jitter(500, 350))
      if (resources().diamond < before) { bought++; log('Upgrade bought:', itemText(slot).slice(0, 80)) }
    }
    try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
    return bought > 0
  }
  async function equipBest() {
    const weapon = items().filter(i => /_sword$/.test(i.name)).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0] ||
      items().filter(i => /_axe$/.test(i.name)).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0]
    if (weapon && bot.heldItem?.name !== weapon.name) try { await bot.equip(weapon, 'hand') } catch {}
    for (const [part, dest, slot] of [['helmet', 'head', 5], ['chestplate', 'torso', 6], ['leggings', 'legs', 7], ['boots', 'feet', 8]]) {
      const piece = items().filter(i => i.name.endsWith('_' + part)).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0]
      if (piece && bot.inventory.slots[slot]?.name !== piece.name) try { await bot.equip(piece, dest) } catch {}
    }
  }
  async function equipBlock() {
    const block = items().find(i => i.name === 'wool') ||
      items().find(i => ['planks', 'end_stone', 'hardened_clay', 'stained_hardened_clay', 'glass'].includes(i.name))
    if (block && bot.heldItem?.name !== block.name) try { await bot.equip(block, 'hand') } catch {}
    return !!block
  }

  // Sneak bridge, forward style like a careful beginner. Place, verify, step, repeat.
  async function bridgeTo(target) {
    if (!target || resources().blocks < 4) { log('Bridge: no target/blocks', target, resources()); return false }
    const bridgeY = Math.floor(bot.entity.position.y) - 1
    const maxSteps = Math.ceil(dist2d(bot.entity.position, target) + 24)
    log('Bridging toward', toObj(target), 'bridgeY', bridgeY, 'blocks', resources().blocks)
    bot.setControlState('sneak', true)
    for (let step = 0; step < maxSteps && mode !== 'stopped' && !dead && phase === 'playing'; step++) {
      const pos = bot.entity.position
      if (dist2d(pos, target) < 2.5) break
      if (pos.y < bridgeY - 1) { log('Bridge: fell below bridge level'); break }
      const enemy = findEnemy(7, true)
      if (enemy) { log('Bridge interrupted by enemy', enemy.username); bot.clearControlStates(); await fightEnemy(enemy.username, 20000); bot.setControlState('sneak', true); continue }
      if (resources().blocks < 1) { log('Bridge: out of blocks at', toObj(pos)); break }

      const remX = target.x - pos.x
      const remZ = target.z - pos.z
      const dir = Math.abs(remX) >= Math.abs(remZ)
        ? new Vec3(Math.sign(remX) || 1, 0, 0)
        : new Vec3(0, 0, Math.sign(remZ) || 1)
      const yaw = Math.atan2(-dir.x, -dir.z)
      const current = new Vec3(Math.floor(pos.x), bridgeY, Math.floor(pos.z))
      const next = current.plus(dir)
      const centre = new Vec3(current.x + 0.5, pos.y, current.z + 0.5)

      // Centre on the current block first, that is what stops most falls.
      await moveExact(centre, yaw, 1300, true)
      if (!solidAt(next)) {
        if (!await equipBlock()) break
        let placed = false
        for (let attempt = 0; attempt < 3 && !solidAt(next); attempt++) {
          const ref = bot.blockAt(current)
          if (!ref || ref.name === 'air') break
          await lookExact(new Vec3(current.x + 0.5 + dir.x * 0.5, bridgeY + 0.5, current.z + 0.5 + dir.z * 0.5))
          try { await bot.placeBlock(ref, dir); placed = true } catch {}
          await sleep(jitter(160, 140))
        }
        if (!solidAt(next)) { log('Bridge: place failed at', toObj(next), 'placed flag', placed); break }
        if (Math.random() < 0.12) await sleep(jitter(250, 350)) // small human pause
      }
      const nextCentre = new Vec3(next.x + 0.5, bot.entity.position.y, next.z + 0.5)
      // Existing bridge ahead: walk it faster. New bridge: sneak step by step.
      const ahead2 = next.plus(dir)
      const ahead3 = ahead2.plus(dir)
      const existing = solidAt(ahead2) && solidAt(ahead3)
      if (existing) {
        bot.setControlState('sneak', false)
        await walkTo(nextCentre, 2, 0.25, true)
        bot.setControlState('sneak', true)
      } else {
        try { await bot.look(yaw, -0.55, false) } catch {}
        await moveExact(nextCentre, yaw, 1600, true)
      }
      if (step % 16 === 15) log('Bridging...', toObj(bot.entity.position), 'blocks left', resources().blocks, 'dist to target', Math.round(dist2d(bot.entity.position, target)))
    }
    try { bot.clearControlStates() } catch {}
    const ok = dist2d(bot.entity.position, target) < 6
    log('Bridge done, near target?', ok, 'pos', toObj(bot.entity.position), 'target', toObj(target))
    return ok
  }
  async function travelTo(target, label) {
    if (!target) return false
    const d = bot.entity.position.distanceTo(target)
    // Try normal path first only when close or a bridge/path probably exists.
    if (d < 40) {
      if (await goto(target, 2, 10000)) return true
    }
    if (resources().blocks >= 8) return bridgeTo(target)
    log(label, 'cannot travel, no blocks', resources())
    return false
  }
  async function breakEnemyBed() {
    const bedPos = point('enemyBed') || rushTarget()
    if (!bedPos) return false
    await goto(bedPos, 2, 7000)
    for (let round = 0; round < 14 && mode === 'bedwars' && !dead; round++) {
      const enemy = findEnemy(6, true)
      if (enemy) { await fightEnemy(enemy.username, 18000); continue }
      const bed = bot.findBlock({ matching: b => b.name === 'bed', maxDistance: 7 })
      const targetBlock = bed || (() => {
        // Dig the defence block closest to where the bed should be.
        let best = null; let bestD = 9
        for (let x = -2; x <= 2; x++) for (let y = 0; y <= 2; y++) for (let z = -2; z <= 2; z++) {
          const p = bedPos.offset(x, y, z)
          const b = bot.blockAt(p)
          if (b && b.name !== 'air' && /wool|planks|end_stone|hardened_clay|glass|obsidian|log/.test(b.name)) {
            const dd = p.distanceTo(bedPos)
            if (dd < bestD) { best = b; bestD = dd }
          }
        }
        return best
      })()
      if (!targetBlock) { log('Enemy bed/defence not found near', toObj(bedPos)); return team.enemyBedBroken }
      const tool = /end_stone|hardened_clay|obsidian/.test(targetBlock.name)
        ? items().filter(i => /_pickaxe$/.test(i.name)).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0]
        : /planks|log/.test(targetBlock.name)
          ? items().filter(i => /_axe$/.test(i.name)).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0]
          : /wool/.test(targetBlock.name) ? items().find(i => i.name === 'shears') : null
      if (tool) try { await bot.equip(tool, 'hand') } catch {}
      if (bot.entity.position.distanceTo(targetBlock.position) > 4) await walkTo(targetBlock.position.offset(0.5, 1, 0.5), 3, 2.4)
      await lookExact(targetBlock.position.offset(0.5, 0.5, 0.5))
      log('Breaking', targetBlock.name, 'at', toObj(targetBlock.position))
      try { await Promise.race([bot.dig(targetBlock), sleep(6000)]) } catch {}
      if (targetBlock.name === 'bed') { team.enemyBedBroken = true; log('Enemy bed broken'); return true }
      await sleep(jitter(200, 200))
    }
    return false
  }
  async function defendBed() {
    const bedPos = point('bed')
    if (!bedPos) { log('Defend: own bed unknown yet'); return }
    await goto(bedPos, 2, 7000)
    if (bot.entity.position.distanceTo(bedPos) > 5) await walkTo(bedPos.offset(0.5, 1, 0.5), 5, 2.5)
    const offsets = [
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0],
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
      [2, 0, 0], [-2, 0, 0], [0, 0, 2], [0, 0, -2]
    ]
    let placed = 0
    for (const [x, y, z] of offsets) {
      const target = bedPos.offset(x, y, z)
      if (solidAt(target)) continue
      const blockItem = items().find(i => i.name === 'end_stone') || items().find(i => i.name === 'planks') ||
        items().find(i => i.name === 'wool')
      if (!blockItem) break
      try { await bot.equip(blockItem, 'hand') } catch {}
      let done = false
      const refs = [[bot.blockAt(bedPos), new Vec3(x, y, z)],
        ...[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,-1,0],[0,1,0]].map(n =>
          [bot.blockAt(target.plus(new Vec3(n[0], n[1], n[2]))), new Vec3(-n[0], -n[1], -n[2])])]
      for (const [ref, face] of refs) {
        if (!ref || ref.name === 'air') continue
        // placeBlock only works with a single-face vector, skip diagonal bed offsets.
        if (Math.abs(face.x) + Math.abs(face.y) + Math.abs(face.z) !== 1) continue
        await lookExact(target.offset(0.5, 0.5, 0.5))
        try { await bot.placeBlock(ref, face); done = true; break } catch {}
      }
      if (done && solidAt(target)) placed++
      await sleep(jitter(280, 260))
    }
    defended = true
    log('Bed defence placed', placed, 'blocks left', resources().blocks)
  }

  async function fightEnemy(who, maxMs = 40000, session = fightSession) {
    let enemy = who ? bot.players[who]?.entity : findEnemy(32, false)
    if (!enemy) { log('Fight: no enemy found'); return }
    await equipBest()
    log('Fighting', enemy.username, 'dist', Math.round(enemy.position.distanceTo(bot.entity.position)), 'weapon', bot.heldItem?.name || 'fist', 'ping', bot.player?.ping ?? '?')
    const end = Date.now() + maxMs
    let lastAttackAt = 0
    let attackCooldown = jitter(210, 90) // a bit worse than a good player, not trash
    let strafeDir = Math.random() < 0.5 ? -1 : 1
    let combatBack = false
    let combatJump = false
    let nextStrafeAt = 0
    let wTapUntil = 0
    let lastSeenAt = Date.now()
    let firstSeenAt = Date.now()
    let aimErr = new Vec3(0, 0, 0)
    let nextAimErrAt = 0
    let ate = false
    let progressPos = bot.entity.position.clone()
    let progressAt = Date.now()
    let swings = 0
    let hits = 0
    while (Date.now() < end && session === fightSession && (mode === 'bedwars' || mode === 'fight') && phase !== 'ended' && !dead && bot.health > 0) {
      const t = bot.players[enemy.username]?.entity || bot.entities[enemy.id]
      if (!t) {
        if (Date.now() - lastSeenAt > 4000) break
        await sleep(180); continue
      }
      enemy = t
      const d = t.position.distanceTo(bot.entity.position)
      const seen = canSee(t)
      if (seen) {
        if (Date.now() - lastSeenAt > 2500) firstSeenAt = Date.now() // reaction delay after losing sight
        lastSeenAt = Date.now()
        if (!CONFIG.botNames.includes(t.username)) team.lastEnemySeen = { username: t.username, pos: toObj(t.position), at: Date.now() }
      }
      if (d > 48) break
      const dy = t.position.y - bot.entity.position.y
      const horiz = dist2d(t.position, bot.entity.position)
      // Blocked by a wall or on another level: pathfind, do not run into blocks.
      if (!seen && d > 4) {
        await chaseWithPathfinder(t, session, 6)
        const t2 = bot.players[t.username]?.entity
        if (t2 && t2.position.y - bot.entity.position.y > 1.35 && dist2d(t2.position, bot.entity.position) < 4.5) {
          await pillarUpTo(t2.position.y, session)
        }
        progressPos = bot.entity.position.clone(); progressAt = Date.now()
        continue
      }
      if (!ate && bot.health <= 9 && loadout().gapple && d > 4) {
        const gap = items().find(i => i.name === 'golden_apple')
        if (gap) {
          ate = true; bot.clearControlStates()
          try { await bot.equip(gap, 'hand'); await bot.consume() } catch {}
          await equipBest(); continue
        }
      }
      // Void gap between us: calculate blocks, bridge if we have enough,
      // otherwise pathfind around instead of running off.
      if (d > 4) {
        const dir = t.position.minus(bot.entity.position); dir.y = 0
        if (dir.norm() > 0) dir.normalize()
        if (voidAhead(dir)) {
          const needed = Math.ceil(horiz) + 2
          if (resources().blocks >= needed) {
            log('Bridging to enemy', t.username, 'need about', needed, 'blocks, have', resources().blocks)
            bot.clearControlStates()
            await bridgeTo(new Vec3(t.position.x, t.position.y, t.position.z))
            await equipBest()
          } else {
            log('Gap needs about', needed, 'blocks, only have', resources().blocks, 'pathfinding around')
            await chaseWithPathfinder(t, session, 6)
          }
          progressPos = bot.entity.position.clone(); progressAt = Date.now()
          continue
        }
      }
      // Target above us: pillar if close, pathfind stairs/scaffold if far.
      if (dy > 1.35 && d > 2.2) {
        if (horiz < 4.5 && resources().blocks >= Math.ceil(dy)) await pillarUpTo(t.position.y, session)
        else await chaseWithPathfinder(t, session, 6)
        progressPos = bot.entity.position.clone(); progressAt = Date.now()
        continue
      }
      // Target well below us: pathfind down instead of jumping blindly.
      if (dy < -3 && d > 4) {
        await chaseWithPathfinder(t, session, 6)
        progressPos = bot.entity.position.clone(); progressAt = Date.now()
        continue
      }
      // Stuck detection: trying to chase but barely moved, recover.
      if (d > 3.4 && Date.now() - progressAt > 1400) {
        const moved = bot.entity.position.distanceTo(progressPos)
        progressPos = bot.entity.position.clone(); progressAt = Date.now()
        if (moved < 0.4) {
          log('Stuck chasing', t.username, 'dist', Math.round(d), 'dy', Math.round(dy), 'recovering')
          bot.clearControlStates()
          if (dy > 1.35 && horiz < 4.5) await pillarUpTo(t.position.y, session)
          else await chaseWithPathfinder(t, session, 6)
          progressPos = bot.entity.position.clone(); progressAt = Date.now()
          continue
        }
      }
      const now = Date.now()
      if (now >= nextAimErrAt) {
        nextAimErrAt = now + jitter(420, 350)
        const speed = t.velocity ? Math.hypot(t.velocity.x, t.velocity.z) : 0
        const amount = 0.07 + Math.min(0.16, speed * 0.5) // strafing you is harder to track
        aimErr = new Vec3((Math.random() - 0.5) * amount * 2, (Math.random() - 0.5) * amount, (Math.random() - 0.5) * amount * 2)
      }
      const leadTicks = clamp((bot.player?.ping || 60) / 50 + 1.5, 2, 5)
      const predicted = t.velocity
        ? t.position.offset(t.velocity.x * leadTicks, 0, t.velocity.z * leadTicks)
        : t.position
      await lookToward(predicted.offset(aimErr.x, 1.32 + aimErr.y, aimErr.z), 0.3)
      if (now >= nextStrafeAt) {
        nextStrafeAt = now + jitter(650, 550)
        strafeDir = Math.random() < 0.2 ? 0 : (Math.random() < 0.5 ? -1 : 1)
        combatBack = Math.random() < 0.35
        combatJump = Math.random() < 0.3
      }
      const wTap = now < wTapUntil
      bot.setControlState('forward', !wTap && d > 2.05)
      bot.setControlState('sprint', !wTap && d > 2.7)
      bot.setControlState('back', d < 1.25 && combatBack)
      bot.setControlState('left', strafeDir < 0 && d <= 5.5)
      bot.setControlState('right', strafeDir > 0 && d <= 5.5)
      bot.setControlState('jump', !!bot.entity.isCollidedHorizontally ||
        (combatJump && d > 2.4 && d < 3.6 && bot.entity.onGround))
      const dx = t.position.x - bot.entity.position.x
      const dz = t.position.z - bot.entity.position.z
      const desiredYaw = Math.atan2(-dx, -dz)
      const yawDiff = Math.abs(wrapAngle(desiredYaw - bot.entity.yaw))
      const reacted = now - firstSeenAt > 220
      if (reacted && d <= 3.05 && Math.abs(dy) < 2 && yawDiff < 0.48 && now - lastAttackAt >= attackCooldown && (seen || d < 1.8)) {
        lastAttackAt = now
        attackCooldown = jitter(205, 95)
        swings++
        const targetSpeed = t.velocity ? Math.hypot(t.velocity.x, t.velocity.z) : 0
        const missChance = d > 2.55 && targetSpeed > 0.18 ? 0.18 : 0.05
        if (Math.random() < missChance) {
          try { bot.swingArm() } catch {} // whiff, you strafed it
        } else {
          bot.attack(t); hits++; wTapUntil = now + jitter(70, 50)
        }
      }
      await sleep(100)
    }
    try { bot.clearControlStates() } catch {}
    log('Fight ended vs', enemy.username, 'swings', swings, 'hits sent', hits, 'my health', bot.health)
  }

  // !fighteachother: circular targets so nobody is left out.
  // Defender -> rusher -> support -> defender. Leader is never the target.
  async function botFightLoop(session) {
    const end = Date.now() + 90000
    let target = CONFIG.botNames[(index + 1) % CONFIG.botNames.length]
    log('Bot fight, target', target, 'not', CONFIG.leader)
    while (Date.now() < end && session === fightSession && mode === 'fight' && !dead && bot.health > 0) {
      targetUsername = target
      await fightEnemy(target, Math.max(1000, end - Date.now()), session)
      if (session !== fightSession || mode !== 'fight' || dead) break
      const alive = CONFIG.botNames.filter(n => n !== username && bot.players[n]?.entity)
        .sort((a, b) => bot.players[a].entity.position.distanceTo(bot.entity.position) -
          bot.players[b].entity.position.distanceTo(bot.entity.position))
      const next = alive.find(n => n !== target)
      if (!next) break // target down and nobody else loaded, round over for me
      target = next
      log('Bot fight switching target to', target)
      await sleep(400)
    }
    if (session === fightSession && mode === 'fight') {
      mode = 'idle'; targetUsername = null
      try { bot.clearControlStates() } catch {}
    }
    log('Bot fight ended')
  }

  async function collectAction() {
    const gen = point('gen')
    if (gen && bot.entity.position.distanceTo(gen) > 5) {
      if (!await goto(gen, 2, 7000)) await walkTo(gen, 4, 2)
    }
    const before = resources().iron + resources().gold
    await collectDrops(7)
    if (resources().iron + resources().gold === before && !nearestDrop()) {
      log('No generator drops found, looking around base')
      const base = point('bed') || point('base') || bot.entity.position
      await walkTo(base.offset(jitter(-5, 10), 0, jitter(-5, 10)), 3, 1.5)
      discoverMap()
    }
  }
  async function rushAction() {
    const target = rushTarget()
    if (!target) { log('Rush: enemy island unknown, teach me with !bridge at enemy island or !enemybed'); await collectAction(); return }
    rushCount++
    log('RUSH', rushCount, 'toward', toObj(target), 'loadout', JSON.stringify(loadout()))
    const reached = await travelTo(target, 'rush')
    if (!reached && dist2d(bot.entity.position, target) > 14) {
      log('Rush failed / out of blocks, returning to grind')
      const bed = point('bed')
      if (bed) await travelTo(bed, 'return')
      return
    }
    const enemy = findEnemy(18, false)
    if (enemy && enemy.position.distanceTo(bot.entity.position) < 7) await fightEnemy(enemy.username, 25000)
    await breakEnemyBed()
    const enemy2 = findEnemy(24, false)
    if (enemy2) await fightEnemy(enemy2.username, 30000)
  }
  async function diamondAction() {
    const target = diamondTarget()
    if (!target || resources().wool < 32) { await collectAction(); return }
    log('Going for diamonds at', toObj(target))
    if (await travelTo(target, 'diamond')) {
      await collectDrops(12)
      const bed = point('bed')
      if (bed) await travelTo(bed, 'return from diamond')
      if (resources().diamond >= 2) await upgrades()
    }
  }
  function decideAction() {
    const l = loadout()
    const bed = point('bed')
    // !bw means fight you. If you are loaded in and roughly on our level,
    // rusher and support come straight at you. Defender joins in when you are
    // close, or when there is no bed to defend (test arena).
    const leader = leaderEntity()
    if (leader && bot?.entity) {
      const ld = leader.position.distanceTo(bot.entity.position)
      const dy = Math.abs(leader.position.y - bot.entity.position.y)
      const noBed = !bed && !point('shop')
      if (dy < 9 && ((role !== 'defender' && ld < 42) || (role === 'defender' && (ld < 26 || (noBed && ld < 64))) || (noBed && ld < 64))) {
        return 'fight'
      }
    }
    const enemyNearMe = findEnemy(role === 'defender' ? 20 : 16, false)
    const enemyNearBase = bed && team.lastEnemySeen && Date.now() - team.lastEnemySeen.at < 8000 &&
      dist2d(toVec(team.lastEnemySeen.pos), bed) < 18
    if (enemyNearMe) return 'fight'
    if (enemyNearBase && role !== 'rusher') return 'fight'
    if (resources().diamond >= 2 && role !== 'rusher') return 'upgrades'

    const firstReady = readyFirstRush()
    const upgradedReady = readyUpgradedRush()
    const canShop = Date.now() - lastShopFailAt > 12000 && nextWantAffordable()

    if (role === 'defender') {
      if (!defended && l.blocks >= 12) return 'defend'
      if (!firstReady || (!upgradedReady && canShop)) return canShop ? 'shop' : 'collect'
      return 'guard'
    }
    if (role === 'rusher') {
      if (!firstReady) return canShop ? 'shop' : 'collect'
      // First rush goes at tier 1. After that, grind upgrades before rushing again,
      // unless already upgraded or shopping is failing.
      if (rushCount >= 1 && !upgradedReady && canShop && bed && bot.entity.position.distanceTo(bed) < 18) return 'shop'
      if (rushCount >= 1 && !upgradedReady && !canShop && l.gold < 7 && bed && bot.entity.position.distanceTo(bed) < 18 &&
          Date.now() - team.gameStartedAt < 420000) return 'collect'
      return 'rush'
    }
    // support
    if (!firstReady) return canShop ? 'shop' : 'collect'
    const gameAge = Date.now() - team.gameStartedAt
    if (gameAge > 70000 && l.wool >= 48 && resources().diamond < 2 && diamondTarget() && rushCount === 0) return 'diamond'
    if (rushCount >= 1 && !upgradedReady && canShop && bed && bot.entity.position.distanceTo(bed) < 18) return 'shop'
    return 'rush'
  }
  async function executeAction(action) {
    log('Action:', action, JSON.stringify(loadout()), 'pos', toObj(bot.entity.position))
    discoverMap()
    if (action === 'collect') await collectAction()
    else if (action === 'shop') await shop()
    else if (action === 'upgrades') { if (!await upgrades()) await collectAction() }
    else if (action === 'defend') { await defendBed(); await collectDrops(5) }
    else if (action === 'guard') {
      const bed = point('bed')
      if (bed && bot.entity.position.distanceTo(bed) > 7) await goto(bed, 3, 6000)
      await collectDrops(6)
      const enemy = findEnemy(20, false)
      if (enemy) await fightEnemy(enemy.username, 25000)
    } else if (action === 'diamond') await diamondAction()
    else if (action === 'rush') await rushAction()
    else if (action === 'fight') {
      if (leaderEntity()) await fightEnemy(CONFIG.leader, 35000)
      else {
        const enemy = findEnemy(32, false)
        if (enemy) await fightEnemy(enemy.username, 35000)
        else await collectAction()
      }
    } else await sleep(800)
  }
  async function brainLoop() {
    if (busy) return
    busy = true
    log('Brain ON')
    while (mode !== 'stopped') {
      try {
        if (!bot?.entity || dead || mode === 'fight') { await sleep(700); continue }
        discoverMap()
        if (mode === 'idle' && phase !== 'playing' && resources().iron + resources().gold > 0) {
          startPlaying('iron/gold in inventory')
        }
        if (mode === 'bedwars' && phase === 'playing') {
          if (Date.now() < actionNotBefore) { await sleep(200); continue }
          await equipBest()
          await executeAction(decideAction())
          await sleep(jitter(200, 300))
        } else {
          if (Date.now() - lastIdleLogAt > 60000) {
            lastIdleLogAt = Date.now()
            log('Idle, phase', phase, 'mode', mode, 'waiting for game or !bw from', CONFIG.leader)
          }
          await lookToward(bot.entity.position.offset(jitter(-4, 8), jitter(0, 1), jitter(-4, 8)), 0.35)
          await sleep(jitter(1600, 1200))
        }
      } catch (e) {
        log('Brain error', e.message)
        try { bot.clearControlStates() } catch {}
        await sleep(1200)
      }
    }
    busy = false
    log('Brain OFF')
  }
  function resetGame(reason) {
    defended = false
    rushCount = 0
    dead = false
    team.bedBroken = false
    team.enemyBedBroken = false
    team.auto = {}
    team.lastEnemySeen = null
    team.gameStartedAt = Date.now()
    log('Game reset:', reason)
  }
  function startPlaying(reason) {
    fightSession++
    if (phase !== 'playing') resetGame(reason)
    phase = 'playing'
    mode = 'bedwars'
    actionNotBefore = Date.now() + index * 650 // stagger CPU, defender first
    log('Phase PLAYING:', reason)
    brainLoop()
  }

  function connect() {
    let endHandled = false
    mode = 'idle'; phase = 'lobby'; movements = null; sentJoin = false; sentAuth = false
    bot = mineflayer.createBot({
      host: CONFIG.host,
      port: CONFIG.port,
      username,
      auth: CONFIG.auth,
      version: CONFIG.version,
      viewDistance: CONFIG.viewDistance,
      checkTimeoutInterval: 90 * 1000
    })
    // Swallow raw socket resets here so Node does not print the giant stack trace.
    // The bot 'error' and 'end' handlers below log it cleanly and reconnect.
    try { bot._client.on('error', () => {}) } catch {}
    try { if (bot._client.socket) bot._client.socket.on('error', () => {}) } catch {}
    bot.loadPlugin(pathfinder)
    try { bot.pathfinder.thinkTimeout = 1200; bot.pathfinder.tickTimeout = 6 } catch {}

    bot.once('spawn', async () => {
      reconnectDelay = 5000
      log('Spawned on', CONFIG.host + ':' + CONFIG.port, 'version', CONFIG.version, 'pos', toObj(bot.entity.position))
      team.auto.base = toObj(bot.entity.position)
      await sleep(1200)
      if (CONFIG.botPassword && !sentAuth) {
        sentAuth = true
        bot.chat(`/login ${CONFIG.botPassword}`)
        await sleep(2500)
      }
      if (CONFIG.joinCommand && !sentJoin) {
        sentJoin = true
        bot.chat(CONFIG.joinCommand)
      }
      brainLoop()
    })
    bot.on('messagestr', msg => {
      const m = msg.toLowerCase()
      if (index === 0) log('[CHAT]', msg.slice(0, 220))
      if (/starting in \d+|waiting for players|has joined \(\d+\/\d+\)|has joined \d+\/\d+/.test(m) && phase !== 'playing') {
        phase = 'waiting'; mode = 'idle'; log('Phase WAITING')
        const secs = m.match(/starting in (\d+)/)
        if (secs) setTimeout(() => startPlaying('countdown finished'), (parseInt(secs[1]) + 2) * 1000)
      }
      if (/protect your bed|game has started|bedwars has started|defend your bed|destroy enemy beds/.test(m)) {
        startPlaying('start message')
      }
      if (/your bed was destroyed|your bed has been destroyed/.test(m)) { team.bedBroken = true; log('Our bed broken') }
      if (/bed was destroyed|bed has been destroyed/.test(m) && !/your bed/.test(m)) { team.enemyBedBroken = true; log('A bed was destroyed, probably enemy') }
      if (/victory|game over|team won|you won|you lost/.test(m) && phase === 'playing') {
        phase = 'ended'; mode = 'idle'; try { bot.clearControlStates() } catch {}; log('Phase ENDED')
      }
    })
    bot.on('chat', async (sender, message) => {
      if (sender !== CONFIG.leader) return
      const cmd = message.trim().toLowerCase()
      const senderPos = bot.players[sender]?.entity?.position
      const teach = key => {
        if (senderPos && index === 0) {
          team.cal[key] = toObj(senderPos); saveCal(); log('Learned', key, team.cal[key])
        }
      }
      if (cmd === '!bw' || cmd === '!bedwars') startPlaying('leader command')
      if (cmd === '!stop') { fightSession++; mode = 'stopped'; targetUsername = null; try { bot.clearControlStates(); bot.pathfinder.setGoal(null) } catch {}; log('Stopped') }
      if (cmd === '!fight') { const session = ++fightSession; targetUsername = sender; mode = 'fight'; if (phase === 'lobby') phase = 'playing'; fightEnemy(sender, 60000, session).finally(() => { if (session === fightSession && mode === 'fight') mode = 'idle' }) }
      if (cmd === '!fighteachother' || cmd === '!ffa') { const session = ++fightSession; mode = 'fight'; if (phase === 'lobby') phase = 'playing'; setTimeout(() => botFightLoop(session), index * 400) }
      if (cmd === '!come' && senderPos) { mode = 'idle'; goto(senderPos, 2, 9000) }
      if (cmd === '!shop') teach('shop')
      if (cmd === '!upgrades') teach('upgrades')
      if (cmd === '!gen') teach('gen')
      if (cmd === '!bed') teach('bed')
      if (cmd === '!enemybed') teach('enemyBed')
      if (cmd === '!bridge') teach('bridgeTo')
      if (cmd === '!diamond') teach('diamond')
      if (cmd === '!resetmap' && index === 0) { team.cal = {}; team.auto = {}; saveCal(); log('Map calibration cleared') }
      if (cmd === '!status' && index === 0) {
        log('STATUS team', JSON.stringify(Object.values(team.state).map(fn => fn())))
        log('STATUS map cal', JSON.stringify(team.cal), 'auto', JSON.stringify(team.auto))
      }
    })
    bot.on('death', () => { dead = true; try { bot.clearControlStates() } catch {}; log('Died') })
    bot.on('respawn', () => {
      dead = false
      log('Respawned at', bot.entity ? toObj(bot.entity.position) : '?', 'loadout', JSON.stringify(loadout()))
      if (phase === 'playing' && mode !== 'fight') { mode = 'bedwars'; brainLoop() }
    })
    bot.on('kicked', reason => {
      const text = JSON.stringify(reason)
      log('Kicked:', text.slice(0, 500))
      if (/throttled/i.test(text)) reconnectDelay = Math.max(reconnectDelay, 15000)
    })
    bot.on('error', e => log('Error:', e.code || e.message))
    bot.on('end', reason => {
      if (endHandled) return
      endHandled = true
      try { bot.clearControlStates() } catch {}
      log('Disconnected:', reason)
      scheduleConnection(username, connect, reconnectDelay)
      reconnectDelay = Math.min(45000, reconnectDelay * 1.6)
    })
  }
  scheduleConnection(username, connect, 0)
}

console.log('[SETUP] Own-server Bedwars bots, Minecraft', CONFIG.version)
console.log('[SETUP] Server:', CONFIG.host + ':' + CONFIG.port, '(change CONFIG.host in app.js to YOUR server)')
console.log('[SETUP] Bots:', CONFIG.botNames.join(', '), 'leader/enemy:', CONFIG.leader)
CONFIG.botNames.forEach((name, i) => createBotInstance(name, i))

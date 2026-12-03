const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
});
const wss = new WebSocketServer({ server, maxPayload: 300000 });
const rooms = new Map();
const W = 800, FLOOR = 360, SIZE = 40;
const PLATFORMS = [{ x: 150, y: 260, w: 160 }, { x: 490, y: 260, w: 160 }, { x: 320, y: 170, w: 160 }];
let nextId = 1;

const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const broadcast = (room, msg) => room.players.forEach(p => send(p.ws, msg));
const image = s => (typeof s === 'string' && s.startsWith('data:image/png;base64,')) ? s : '';

function makeLevel() {
  const spikes = [], boosts = [];
  let x = 500;
  while (x < 7600) {
    spikes.push({ x, w: 30 + Math.floor(Math.random() * 3) * 15 });
    if (Math.random() < 0.2) boosts.push({ x: x + 130, taken: [] });
    x += 260 + Math.random() * 220;
  }
  return { spikes, boosts, end: 8000 };
}

function reset(room) {
  room.bullets = [];
  room.over = 0;
  room.winner = '';
  room.wave = -400;
  room.level = room.mode === 'tsunami' ? makeLevel() : null;
  let i = 0;
  room.players.forEach(p => {
    Object.assign(p, {
      x: room.mode === 'pvp' ? 60 + (i % 6) * 135 : 100, y: FLOOR - SIZE,
      vy: 0, face: 1, hp: 100, alive: true, done: false,
      cool: 0, swing: 0, stun: 0, boost: 0, ground: true
    });
    i++;
  });
  broadcast(room, { type: 'level', level: room.level, mode: room.mode });
}

function hurt(p, amount) {
  p.hp -= amount;
  if (p.hp <= 0) { p.hp = 0; p.alive = false; }
}

function step(room) {
  const players = [...room.players.values()];
  if (room.over) {
    if (--room.over <= 0) reset(room);
    return;
  }
  const race = room.mode === 'tsunami';
  for (const p of players) {
    if (!p.alive || p.done) continue;
    const k = p.keys;
    const dir = (k.right ? 1 : 0) - (k.left ? 1 : 0);
    if (dir) p.face = dir;
    const speed = p.boost > 0 ? 9 : 5;
    p.x = Math.max(0, Math.min(race ? room.level.end : W - SIZE, p.x + dir * speed));
    if (k.jump && p.ground) p.vy = -14;
    const oldBottom = p.y + SIZE;
    p.vy += 0.8;
    p.y += p.vy;
    p.ground = false;
    if (p.y + SIZE >= FLOOR) { p.y = FLOOR - SIZE; p.vy = 0; p.ground = true; }
    if (!race) {
      for (const f of PLATFORMS) {
        if (p.vy >= 0 && oldBottom <= f.y && p.y + SIZE >= f.y && p.x + SIZE > f.x && p.x < f.x + f.w) {
          p.y = f.y - SIZE; p.vy = 0; p.ground = true;
        }
      }
    }
    p.cool--; p.swing--; p.stun--; p.boost--;

    if (race) {
      const onSpike = room.level.spikes.some(s => p.x + SIZE - 8 > s.x && p.x + 8 < s.x + s.w);
      if (onSpike && p.y + SIZE > FLOOR - 15 && p.stun <= 0) { p.stun = 45; p.vy = -9; p.x = Math.max(0, p.x - 60); }
      for (const b of room.level.boosts) {
        if (!b.taken.includes(p.id) && Math.abs(p.x - b.x) < 30 && p.y > FLOOR - 90) { b.taken.push(p.id); p.boost = 90; }
      }
      if (p.x >= room.level.end) { p.done = true; if (!room.winner) room.winner = p.name; }
      if (p.x < room.wave) p.alive = false;
    } else if (k.attack && p.cool <= 0) {
      if (p.weapon === 'gun') {
        p.cool = 15;
        room.bullets.push({ x: p.x + SIZE / 2 + p.face * 25, y: p.y + SIZE / 2, vx: p.face * 13, owner: p.id });
      } else {
        p.cool = 18; p.swing = 8;
        for (const o of players) {
          const dx = (o.x - p.x) * p.face;
          if (o !== p && o.alive && dx > -10 && dx < 75 && Math.abs(o.y - p.y) < 45) hurt(o, 25);
        }
      }
    }
  }

  if (race) {
    room.wave += 3.2;
    if (players.length && players.every(p => !p.alive || p.done)) {
      room.winner = room.winner ? room.winner + ' escaped first!' : 'The tsunami wins!';
      room.over = 150;
    }
  } else {
    room.bullets = room.bullets.filter(b => {
      b.x += b.vx;
      const hit = players.find(o => o.id !== b.owner && o.alive && b.x > o.x && b.x < o.x + SIZE && b.y > o.y && b.y < o.y + SIZE);
      if (hit) hurt(hit, 10);
      return !hit && b.x > 0 && b.x < W;
    });
    const left = players.filter(p => p.alive);
    if (players.length > 1 && left.length <= 1) {
      room.winner = left[0] ? left[0].name + ' wins!' : 'Draw!';
      room.over = 150;
    }
    // Alone in the room: respawn instead of staying dead
    if (players.length === 1 && !left.length) reset(room);
  }
}

wss.on('connection', ws => {
  let room = null, me = null;
  ws.on('error', () => {});
  ws.on('message', data => {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m) return;
    if (m.type === 'join' && !me) {
      const mode = m.mode === 'tsunami' ? 'tsunami' : 'pvp';
      const code = mode + ':' + String(m.room || 'friends').slice(0, 20).toLowerCase();
      const isNew = !rooms.has(code);
      if (isNew) rooms.set(code, { mode, players: new Map(), bullets: [] });
      room = rooms.get(code);
      if (room.players.size >= 6) { room = null; return send(ws, { type: 'full' }); }
      me = {
        id: nextId++, ws, keys: {}, name: String(m.name || 'Player').slice(0, 12),
        weapon: m.weapon === 'gun' ? 'gun' : 'sword',
        art: image(m.art), weaponArt: image(m.weaponArt)
      };
      room.players.set(me.id, me);
      if (isNew) reset(room);
      else {
        // Join mid-round: wait for the next round
        Object.assign(me, { x: 100, y: FLOOR - SIZE, vy: 0, face: 1, hp: 0, alive: false, done: false, cool: 0, swing: 0, stun: 0, boost: 0 });
        if (room.players.size === 2 && room.mode === 'pvp') reset(room);
        else send(ws, { type: 'level', level: room.level, mode });
      }
      send(ws, { type: 'you', id: me.id });
      broadcast(room, { type: 'looks', looks: [...room.players.values()].map(p => ({ id: p.id, name: p.name, weapon: p.weapon, art: p.art, weaponArt: p.weaponArt })) });
    } else if (m.type === 'keys' && me) {
      me.keys = m.keys || {};
    }
  });
  ws.on('close', () => {
    if (!me) return;
    room.players.delete(me.id);
    if (!room.players.size) for (const [c, r] of rooms) if (r === room) rooms.delete(c);
  });
});

setInterval(() => {
  rooms.forEach(room => {
    step(room);
    broadcast(room, {
      type: 'state', wave: room.wave, bullets: room.bullets,
      winner: room.over ? room.winner : '',
      players: [...room.players.values()].map(p => ({
        id: p.id, x: p.x, y: p.y, face: p.face, hp: p.hp, alive: p.alive,
        done: p.done, swing: p.swing > 0, stun: p.stun > 0, boost: p.boost > 0
      }))
    });
  });
}, 1000 / 30);

server.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Game running'));

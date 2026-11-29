/**
 * Zero-dependency RFC6455 geohash relay for symmetric CGNAT fallback.
 * Protocol: text {op:"join", room, peer} then opaque text/binary fan-out to the room.
 * Run: npm run relay  (PORT env overrides 8787). Payloads are never inspected.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

const PORT = Number(process.env.PORT ?? 8787);
const MAX_FRAME = 1_500_000;
const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface Client {
  socket: Duplex;
  peer: string;
  room: string | null;
  alive: boolean;
  buffer: Buffer;
}

const clients = new Set<Client>();
const rooms = new Map<string, Set<Client>>();

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function send(client: Client, opcode: number, payload: Buffer): void {
  if (!client.socket.writable) return;
  try {
    client.socket.write(frame(opcode, payload));
  } catch {
    /* socket closing */
  }
}

function sendJson(client: Client, data: unknown): void {
  send(client, 0x1, Buffer.from(JSON.stringify(data)));
}

function leaveRoom(client: Client): void {
  if (!client.room) return;
  const members = rooms.get(client.room);
  members?.delete(client);
  if (members && members.size === 0) rooms.delete(client.room);
  client.room = null;
}

function joinRoom(client: Client, room: string): void {
  if (!/^[A-Za-z0-9:_-]{1,64}$/.test(room)) {
    sendJson(client, { op: 'error', message: 'invalid room' });
    return;
  }
  leaveRoom(client);
  client.room = room;
  let members = rooms.get(room);
  if (!members) {
    members = new Set();
    rooms.set(room, members);
  }
  members.add(client);
  const peers = [...members].filter((member) => member !== client).map((member) => member.peer);
  sendJson(client, { op: 'joined', room, peers });
  broadcast(client, Buffer.from(JSON.stringify({ op: 'peer', peer: client.peer, room })), 0x1);
}

function broadcast(from: Client, payload: Buffer, opcode: number): void {
  if (!from.room) return;
  const members = rooms.get(from.room);
  if (!members) return;
  for (const member of members) {
    if (member !== from) send(member, opcode, payload);
  }
}

function handleText(client: Client, text: string): void {
  try {
    const message = JSON.parse(text) as { op?: string; room?: string; peer?: string };
    if (message.op === 'join' && typeof message.room === 'string') {
      client.peer = typeof message.peer === 'string' ? message.peer.slice(0, 64) : client.peer;
      joinRoom(client, message.room);
      return;
    }
    if (!client.room) {
      sendJson(client, { op: 'error', message: 'join required' });
      return;
    }
    broadcast(client, Buffer.from(text), 0x1);
  } catch {
    sendJson(client, { op: 'error', message: 'invalid text frame' });
  }
}

function parseFrames(client: Client): void {
  let buffer = client.buffer;
  while (buffer.length >= 2) {
    const first = buffer[0];
    const second = buffer[1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) break;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) break;
      const big = buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME)) {
        client.socket.destroy();
        return;
      }
      length = Number(big);
      offset = 10;
    }
    if (length > MAX_FRAME) {
      client.socket.destroy();
      return;
    }
    if (masked) {
      if (buffer.length < offset + 4) break;
      offset += 4;
    }
    if (buffer.length < offset + length) break;
    let payload = buffer.subarray(offset, offset + length);
    if (masked) {
      const mask = buffer.subarray(offset - 4, offset);
      const unmasked = Buffer.alloc(length);
      for (let i = 0; i < length; i++) unmasked[i] = payload[i] ^ mask[i % 4];
      payload = unmasked;
    }
    buffer = buffer.subarray(offset + length);
    if (opcode === 0x8) {
      send(client, 0x8, Buffer.alloc(0));
      client.socket.end();
      return;
    }
    if (opcode === 0x9) {
      send(client, 0xa, payload);
      continue;
    }
    if (opcode === 0xa) {
      client.alive = true;
      continue;
    }
    if (opcode === 0x1) {
      handleText(client, payload.toString('utf8'));
      continue;
    }
    if (opcode === 0x2) {
      if (client.room) broadcast(client, payload, 0x2);
    }
  }
  client.buffer = buffer;
}

function upgrade(request: IncomingMessage, socket: Duplex): void {
  const key = request.headers['sec-websocket-key'];
  if (typeof key !== 'string') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  const accept = createHash('sha1').update(key + MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const client: Client = {
    socket,
    peer: `peer-${Math.random().toString(36).slice(2, 8)}`,
    room: null,
    alive: true,
    buffer: Buffer.alloc(0),
  };
  clients.add(client);
  socket.on('data', (chunk: Buffer) => {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    if (client.buffer.length > MAX_FRAME * 2) {
      socket.destroy();
      return;
    }
    parseFrames(client);
  });
  socket.on('close', () => {
    leaveRoom(client);
    clients.delete(client);
  });
  socket.on('error', () => {
    leaveRoom(client);
    clients.delete(client);
  });
}

const server: Server = createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    response.end(
      JSON.stringify({
        ok: true,
        service: 'greenwave-geohash-relay',
        rooms: rooms.size,
        clients: clients.size,
        uptime: Math.round(process.uptime()),
      }),
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  response.end('GreenWave geohash relay · connect via WebSocket\n');
});

server.on('upgrade', (request: IncomingMessage, socket) => upgrade(request, socket));

setInterval(() => {
  for (const client of clients) {
    if (!client.alive) {
      client.socket.destroy();
      leaveRoom(client);
      clients.delete(client);
      continue;
    }
    client.alive = false;
    send(client, 0x9, Buffer.from('gw'));
  }
}, 20_000).unref();

server.listen(PORT, () => {
  console.log(`[greenwave-relay] ws://0.0.0.0:${PORT} · geohash rooms · zero payload inspection`);
});

export { server };

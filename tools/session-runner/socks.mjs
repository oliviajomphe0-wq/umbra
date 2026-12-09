// Minimal SOCKS5 agent (Node built-ins only) with username/password auth.
// Each session gets its own credentials so Tor's IsolateSOCKSAuth places
// streamson separate circuits.
import http from 'node:http';
import net from 'node:net';

export class Socks5Agent extends http.Agent {
  constructor(proxyHost, proxyPort, username = '', password = '', options = {}) {
    super({ keepAlive: false, ...options });
    this.proxyHost = proxyHost;
    this.proxyPort = proxyPort;
    this.username = String(username || '');
    this.password = String(password || '');
    // http.Agent's constructor installs its own createConnection property,
    // shadowing any prototype override — install ours explicitly.
    this.createConnection = (options, callback) => this._createConnection(options, callback);
  }

  _createConnection(options, callback) {
    const targetHost = String(options.host || '');
    const targetPort = Number(options.port || 80);
    const useAuth = Boolean(this.username);
    const socket = net.connect(this.proxyPort, this.proxyHost);

    let buffer = Buffer.alloc(0);
    let step = 0; // 0 greeting, 1 auth, 2 connect-reply
    let settled = false;

    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      clearTimeout(timer);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      callback(err instanceof Error ? err : new Error(String(err)));
    };
    const onError = (err) => fail(err);
    const onClose = () => fail(new Error('SOCKS proxy closed during handshake'));
    const timer = setTimeout(() => fail(new Error('SOCKS handshake timed out')), 15_000);
    timer.unref?.();

    const sendConnect = () => {
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length > 255) throw new Error('target host too long for SOCKS5');
      socket.write(
        Buffer.concat([
          Buffer.from([5, 1, 0, 3, hostBuf.length]),
          hostBuf,
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
        ]),
      );
      step = 2;
    };

    const sendAuth = () => {
      const user = Buffer.from(this.username, 'utf8');
      const pass = Buffer.from(this.password, 'utf8');
      if (user.length > 255 || pass.length > 255) throw new Error('SOCKS credentials too long');
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      step = 1;
    };

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        for (;;) {
          if (step === 0) {
            if (buffer.length < 2) return;
            const ver = buffer[0];
            const method = buffer[1];
            if (ver !== 5) throw new Error('bad SOCKS version');
            buffer = buffer.subarray(2);
            if (method === 2) {
              sendAuth();
              continue;
            }
            if (method === 0) {
              sendConnect();
              continue;
            }
            throw new Error('SOCKS proxy rejected authentication methods');
          }
          if (step === 1) {
            if (buffer.length < 2) return;
            const ver = buffer[0];
            const status = buffer[1];
            if (ver !== 1 || status !== 0) throw new Error('SOCKS authentication failed');
            buffer = buffer.subarray(2);
            sendConnect();
            continue;
          }
          // step 2: peek the reply length before consuming anything.
          if (buffer.length < 4) return;
          const rep = buffer[1];
          const atyp = buffer[3];
          let addrLen;
          if (atyp === 1) addrLen = 4;
          else if (atyp === 4) addrLen = 16;
          else if (atyp === 3) {
            if (buffer.length < 5) return;
            addrLen = 1 + buffer[4];
          } else {
            throw new Error('unknown SOCKS address type');
          }
          const total = 4 + addrLen + 2;
          if (buffer.length < total) return;
          buffer = buffer.subarray(total);
          if (rep !== 0) throw new Error(`SOCKS connect failed (reply ${rep})`);
          settled = true;
          cleanup();
          if (buffer.length) socket.unshift(Buffer.from(buffer));
          callback(null, socket);
          return;
        }
      } catch (err) {
        fail(err);
      }
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('connect', () => {
      socket.write(useAuth ? Buffer.from([5, 1, 2]) : Buffer.from([5, 1, 0]));
    });
    // Deliberately return nothing: Node's Agent treats a returned socket as
    // ready immediately and would flush the HTTP request before the SOCKS
    // handshake completes. Delivery happens only via the callback above.
  }
}

export function parseSocksEndpoint(value = '127.0.0.1:9050') {
  const text = String(value).trim();
  const idx = text.lastIndexOf(':');
  if (idx <= 0) throw new Error(`invalid SOCKS endpoint: ${value}`);
  const host = text.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(text.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid SOCKS endpoint: ${value}`);
  }
  return { host, port };
}

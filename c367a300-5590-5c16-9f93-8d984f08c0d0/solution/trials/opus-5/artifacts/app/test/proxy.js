'use strict';
// A throwaway TCP proxy used by the tests to simulate the database going away
// and coming back.  Listens on argv[2], forwards to argv[3]:argv[4].

const net = require('node:net');

const listenPort = Number(process.argv[2]);
const targetHost = process.argv[3];
const targetPort = Number(process.argv[4]);

const sockets = new Set();

const server = net.createServer((client) => {
  sockets.add(client);
  const upstream = net.createConnection({ host: targetHost, port: targetPort });
  sockets.add(upstream);
  client.on('error', () => client.destroy());
  upstream.on('error', () => {
    client.destroy();
    upstream.destroy();
  });
  client.on('close', () => {
    sockets.delete(client);
    upstream.destroy();
  });
  upstream.on('close', () => {
    sockets.delete(upstream);
    client.destroy();
  });
  client.pipe(upstream);
  upstream.pipe(client);
});

server.listen(listenPort, '127.0.0.1', () => {
  process.stdout.write('proxy listening\n');
});

process.on('SIGTERM', () => {
  for (const s of sockets) s.destroy();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200);
});

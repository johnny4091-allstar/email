// Modules of Node that have no place on a phone: fs, http, https, child_process, zlib, worker_threads, and the proxy library.
// They can be imported; using them fails. Web requests go through host.http, files through host.files.
// zlib has no createDeflateRaw, which is how ImapFlow knows that it cannot compress the connection.
const absent = (name) => () => { throw Object.assign(new Error(`${name} is not available on Android`), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }); };
export const createReadStream = absent('fs'), createWriteStream = absent('fs'), readFile = absent('fs'), readFileSync = absent('fs'), writeFile = absent('fs'), stat = absent('fs'), unlink = absent('fs'), existsSync = () => false;
export const request = absent('http'), get = absent('http'), createServer = absent('http');
export const spawn = absent('child_process'), exec = absent('child_process'), execFile = absent('child_process');
export const createGunzip = absent('zlib'), createInflate = absent('zlib'), createInflateRaw = absent('zlib'), createBrotliDecompress = absent('zlib'), constants = {};
export const isMainThread = true, threadId = 0, parentPort = null;
export class Agent {}
export class Worker { constructor() { absent('worker_threads')(); } }
export class SocksClient { static createConnection() { return Promise.reject(new Error('A proxy is not available on Android')); } }
export const promises = {};
export default { createReadStream, createWriteStream, readFile, readFileSync, writeFile, stat, unlink, existsSync, request, get, createServer, spawn, exec, execFile, createGunzip, createInflate, createInflateRaw, createBrotliDecompress, constants, isMainThread, threadId, parentPort, Agent, Worker, SocksClient, promises };

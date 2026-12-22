// Takes the place of pino, ImapFlow's logger. Its lines name people and mailboxes; the phone's system log is no place for them.
const none = () => {};
const logger = { level: 'silent', trace: none, debug: none, info: none, warn: none, error: none, fatal: none, silent: none, child: () => logger, bindings: () => ({}), isLevelEnabled: () => false, flush: none };
export const pino = () => logger;
export default pino;

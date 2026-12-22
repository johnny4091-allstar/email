// Words and small rules used by the page and by the server.
export const PLATFORMS = { windows: 'Windows', android: 'Android' };
export const CHANNELS = { stable: 'Everyone', beta: 'Testers' };
/** From so many of 100 devices on, a step asks for the password. */
export const MANY = 50;

/** 1.4.2 -> 1004002, the number versions are compared by; NaN when it is no version. */
export const codeOf = (version) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(version || '');
  return m ? m[1] * 1e6 + m[2] * 1e3 + Number(m[3]) : NaN;
};
/** The next number after a version, or null after the last one there can be. */
export const after = (version) => {
  const [a, b, c] = version.split('.').map(Number);
  return c < 999 ? `${a}.${b}.${c + 1}` : b < 999 ? `${a}.${b + 1}.0` : a < 999 ? `${a + 1}.0.0` : null;
};
export const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);

const ANDROID = { 24: '7', 25: '7.1', 26: '8', 27: '8.1', 28: '9', 29: '10', 30: '11', 31: '12', 32: '12', 33: '13', 34: '14', 35: '15', 36: '16' };
/** The oldest system a release runs on, as people know it. */
export const systemName = (platform, system) => {
  if (platform === 'android') return ANDROID[system] ? `Android ${ANDROID[system]} or later` : `Android, level ${system} or later`;
  const [major, minor, build] = String(system).split('.').map(Number);
  return major === 10 ? `Windows ${build >= 22000 ? 11 : 10} or later` : `Windows ${major}.${minor || 0} or later`;
};

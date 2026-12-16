// What people read when something fails. The raw error goes to the log.
const NETWORK = 'The connection failed. Check your internet connection and try again.';
const MESSAGES = {
  ENOENT: 'That file or folder no longer exists.', EISDIR: 'That is a folder, not a file.',
  EACCES: 'DropoVPN doesn’t have permission to do that.', EPERM: 'DropoVPN doesn’t have permission to do that.', EROFS: 'That location can’t be changed.',
  ENOSPC: 'This device is out of disk space.', EADDRINUSE: 'That port is already in use.',
  ECONNREFUSED: 'The other side refused the connection.', ENOTFOUND: 'That address couldn’t be found. Check your internet connection and try again.', EAI_AGAIN: 'That address couldn’t be found. Check your internet connection and try again.',
  ETIMEDOUT: NETWORK, ECONNRESET: NETWORK, EPIPE: NETWORK, ENETUNREACH: NETWORK, EHOSTUNREACH: NETWORK, UND_ERR_CONNECT_TIMEOUT: NETWORK, UND_ERR_SOCKET: NETWORK
};
export function friendlyError(error, unreadable = 'That file isn’t in a format DropoVPN can read.') {
  if (error instanceof SyntaxError) return unreadable;
  const known = MESSAGES[error?.code] || MESSAGES[error?.cause?.code];
  if (known) return known;
  return error?.message === 'fetch failed' ? NETWORK : error?.message || 'The operation could not be completed.';
}

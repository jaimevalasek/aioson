'use strict';

/**
 * The program and arguments that open an address in the default browser, or
 * null when the address is not a valid http(s) URL. The address travels as a
 * literal argv element, so shell metacharacters inside it cannot escape.
 */
function browserLaunch(url, platform = process.platform) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const target = parsed.toString();
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '', target] };
  return { command: platform === 'darwin' ? 'open' : 'xdg-open', args: [target] };
}

module.exports = { browserLaunch };

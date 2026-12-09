const LOGIN_INIT_FAILED = -4201;

function isTerminalConnectionError(code) {
  return Number(code) === 400 || Number(code) === LOGIN_INIT_FAILED;
}

module.exports = { LOGIN_INIT_FAILED, isTerminalConnectionError };

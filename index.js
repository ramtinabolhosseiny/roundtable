// Vercel adapter: run the same Express app as a serverless function.
// The app (including its static files and /api/* proxy) is defined in
// ../server.js; requiring it here does NOT start a listener — see the
// `require.main === module` guard at the bottom of server.js.
'use strict';

module.exports = require('../server');

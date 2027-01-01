/**
 * Entry of the suite, so that `node --test veggie-server/test/` (a folder, which Node 22 resolves to this index.js)
 * runs every test file. `node --test veggie-server/test/*.test.js` runs the same tests file by file.
 */

import './rules.test.js';
import './feedback.test.js';
import './checks.test.js';
import './departures.test.js';
import './poller.test.js';
import './realtime.test.js';
import './venues.test.js';
import './sitefacts.test.js';
import './reports.test.js';
import './photos.test.js';

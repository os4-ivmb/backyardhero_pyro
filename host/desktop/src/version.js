'use strict';

// npm and Electron need semver, so a release candidate is packaged as
// 0.44.4-rc.1. Its tag, installer names and everything people read use
// 0.44.4.rc.1. A finished version is the same in both forms.
const displayVersion = (version) => String(version).replace('-rc.', '.rc.');

module.exports = { displayVersion };

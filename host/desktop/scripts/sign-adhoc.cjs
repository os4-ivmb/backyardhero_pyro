'use strict';

const { signAsync } = require('@electron/osx-sign');

// electron-builder 25 looks up "-" as a certificate name. Pass the ad-hoc
// identity directly to the signer, retaining the project's per-file options.
exports.sign = options => signAsync({
  ...options,
  identity: '-',
  identityValidation: false,
  preAutoEntitlements: false,
  preEmbedProvisioningProfile: false,
  optionsForFile: file => ({ ...options.optionsForFile(file), timestamp: 'none' }),
});

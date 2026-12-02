'use strict';

/**
 * Shared allowlisted file-picker dialog specs for Electron `dialog:pick-file`.
 */
function getFilePickerSpec(kind, platform = process.platform) {
  switch (kind) {
    case 'whisper-cli':
      return {
        title: 'Select Whisper CLI executable',
        filters: platform === 'win32'
          ? [{ name: 'Executable (.exe)', extensions: ['exe'] }]
          : [{ name: 'All files', extensions: ['*'] }],
      };
    case 'whisper-model':
      return {
        title: 'Select Whisper GGML model',
        filters: [{ name: 'Whisper GGML model (.bin, .gguf)', extensions: ['bin', 'gguf'] }],
      };
    default:
      return null;
  }
}

function resolvePickedPath(dialogResult) {
  if (!dialogResult || dialogResult.canceled) return null;
  const first = Array.isArray(dialogResult.filePaths) ? dialogResult.filePaths[0] : null;
  return typeof first === 'string' && first.trim() ? first : null;
}

module.exports = { getFilePickerSpec, resolvePickedPath };

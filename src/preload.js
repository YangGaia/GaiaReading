'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  describeDroppedBooks: (files) => ipcRenderer.invoke('book:describe-drop', files.map((file) => webUtils.getPathForFile(file))),
  keepTemporaryBook: (book, records) => ipcRenderer.invoke('library:keep-book', { book, records }),
  missingBookFiles: (paths) => ipcRenderer.invoke('library:missing-files', paths),
  relocateBook: (oldPath) => ipcRenderer.invoke('library:relocate-book', oldPath),
  readBook: (filePath) => ipcRenderer.invoke('book:read', filePath),
  metadata: (filePath) => ipcRenderer.invoke('book:metadata', filePath),
  cancelBookImport: () => ipcRenderer.invoke('book:metadata:cancel'),
  mobiOpen: (filePath) => ipcRenderer.invoke('mobi:open', filePath),
  mobiChapter: (sessionId, index) => ipcRenderer.invoke('mobi:chapter', { sessionId, index }),
  mobiResolveHref: (sessionId, href) => ipcRenderer.invoke('mobi:resolve-href', { sessionId, href }),
  mobiClose: (sessionId) => ipcRenderer.invoke('mobi:close', sessionId),
  stateGet: (key) => ipcRenderer.invoke('state:get', key),
  stateSet: (key, value) => ipcRenderer.invoke('state:set', { key, value }),
  searchIndexGet: (filePath) => ipcRenderer.invoke('search:index:get', filePath),
  searchIndexSet: (filePath, sections) => ipcRenderer.invoke('search:index:set', { filePath, sections }),
  aiProfilesGet: () => ipcRenderer.invoke('ai:profiles:get'),
  aiProfileSave: (profile) => ipcRenderer.invoke('ai:profile:save', profile),
  aiProfileActivate: (profileId) => ipcRenderer.invoke('ai:profile:activate', profileId),
  aiProfileDelete: (profileId) => ipcRenderer.invoke('ai:profile:delete', profileId),
  aiProfileTest: (profileId) => ipcRenderer.invoke('ai:profile:test', profileId),
  aiProfileModels: (profile) => ipcRenderer.invoke('ai:profile:models', profile),
  aiChat: (payload) => ipcRenderer.invoke('ai:chat', payload),
  aiChatCancel: (requestId) => ipcRenderer.invoke('ai:chat:cancel', requestId),
  aiAliceComment: (payload) => ipcRenderer.invoke('ai:alice-comment', payload),
  dictionaryOpen: (query) => ipcRenderer.invoke('dictionary:open', query),
  searchWeb: (query, options) => ipcRenderer.invoke('selection:search', { query, ...(options || {}) }),
  displayFrequency: () => ipcRenderer.invoke('display:frequency'),
  onDisplayFrequencyChanged: (callback) => {
    const listener = (event, frequency) => callback(frequency);
    ipcRenderer.on('display:frequency-changed', listener);
    return () => ipcRenderer.removeListener('display:frequency-changed', listener);
  },
  isWindowFocused: () => ipcRenderer.invoke('window:is-focused'),
  setFullScreen: (enabled) => ipcRenderer.invoke('window:fullscreen:set', !!enabled),
  onFullScreenChanged: (callback) => {
    const listener = (_event, enabled) => callback(!!enabled);
    ipcRenderer.on('window:fullscreen-changed', listener);
    return () => ipcRenderer.removeListener('window:fullscreen-changed', listener);
  },
  onWindowFocusChanged: (callback) => {
    const listener = (event, focused) => callback(!!focused);
    ipcRenderer.on('window:focus-changed', listener);
    return () => ipcRenderer.removeListener('window:focus-changed', listener);
  },
});

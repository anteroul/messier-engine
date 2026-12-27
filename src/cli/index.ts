// Everything the command line's Node side (scripts/messier.mjs) uses, in one module: it's bundled once, so the engine's
// singletons (input, sceneManager, the physics module) exist once.
export { checkProject, formatReport, readOnly, type CheckReport, type Diagnostic } from './check';
export { ProjectSession } from './session';
export { McpServer, MCP_VERSIONS, clientName } from './mcp';
export { ToolRouter, EDITOR_TIMEOUT_MS, bridgeTools, type EditorLink, type ToolTarget } from './bridge';
export { BRIDGE_FILE, BRIDGE_PROTOCOL } from '../agent/bridgeProtocol';
export { projectTools } from './projectTools';
export { runScene, type RunOptions, type RunReport } from './run';
export { screenshot, decodeBitmap } from './screenshot';
export { buildGame, zipGame, gameFileName } from './build';
export { readReportUrl } from '../engine/project';
export { newProject, agentsGuide, templateScene, SCENE_TEMPLATES } from './newProject';
export { encodePNG, decodePNG } from './png';
export { basisFactory, createBasisTranscoder, setTextureTranscoder } from '../engine/textureTranscoder';
export { createBasisEncoder } from '../textureCompression';
export { runTool } from '../agent/tools';
export { TSCONFIG_TEXT, TYPES_PATH, writeProjectFolder, writeTypeFiles, MemoryFolder } from '../engine/projectFolder';

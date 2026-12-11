/**
 * Config Management Utilities
 * Handles reading/writing StatEnv configuration files
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Config file locations
const CONFIG_FILES = ['.statenvrc', 'statenv.config.json', '.statenv.json'];

/**
 * Find and read the config file
 */
export function readConfig() {
  for (const configFile of CONFIG_FILES) {
    const configPath = join(process.cwd(), configFile);
    if (existsSync(configPath)) {
      try {
        const content = readFileSync(configPath, 'utf-8');
        return JSON.parse(content);
      } catch (error) {
        throw new Error(`Invalid config file ${configFile}: ${error.message}`);
      }
    }
  }
  return null;
}

/**
 * Write config to file
 */
export function writeConfig(config, filename = '.statenvrc') {
  const configPath = join(process.cwd(), filename);
  try {
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
    return configPath;
  } catch (error) {
    throw new Error(`Failed to write config: ${error.message}`);
  }
}

/**
 * Read the main worker config from src/index.js
 * Imports the worker module and reads its exported APP_CONFIG.
 * Safe in Node: caches/env are only touched inside fetch(), so the module
 * has no top-level runtime side effects.
 */
export async function readWorkerConfig() {
  const workerPath = join(process.cwd(), 'src', 'index.js');

  if (!existsSync(workerPath)) {
    return null;
  }

  try {
    const mod = await import(pathToFileURL(workerPath).href);
    const config = mod.APP_CONFIG;
    return config && typeof config === 'object' ? config : null;
  } catch (error) {
    throw new Error(`Failed to read worker config: ${error.message}`);
  }
}

/**
 * Validate configuration structure
 */
export function validateConfig(config) {
  const errors = [];
  const warnings = [];

  if (!config || typeof config !== 'object') {
    errors.push('Config must be an object');
    return { valid: false, errors, warnings };
  }

  // Validate each app
  for (const [appName, appConfig] of Object.entries(config)) {
    // Validate app name
    if (!/^[a-z][a-z0-9_-]*$/i.test(appName)) {
      errors.push(`Invalid app name: ${appName}`);
    }

    // Validate origins
    if (!appConfig.origins || !Array.isArray(appConfig.origins)) {
      errors.push(`${appName}: origins must be an array`);
    } else if (appConfig.origins.length === 0) {
      errors.push(`${appName}: at least one origin is required`);
    } else {
      // Validate each origin
      for (const origin of appConfig.origins) {
        try {
          new URL(origin);
        } catch {
          errors.push(`${appName}: invalid origin URL: ${origin}`);
        }
      }
    }

    // Validate APIs
    if (!appConfig.apis || typeof appConfig.apis !== 'object') {
      errors.push(`${appName}: apis must be an object`);
      continue;
    }

    if (Object.keys(appConfig.apis).length === 0) {
      warnings.push(`${appName}: no APIs defined`);
    }

    // Validate storage flag
    if (appConfig.kv !== undefined && typeof appConfig.kv !== 'boolean') {
      errors.push(`${appName}: kv must be a boolean`);
    }
    if (appConfig.credentials !== undefined && typeof appConfig.credentials !== 'boolean') {
      errors.push(`${appName}: credentials must be a boolean`);
    }
    if (appConfig.kv && 'kv' in (appConfig.apis || {})) {
      errors.push(`${appName}: API name "kv" is reserved for storage`);
    }

    // Validate each API
    for (const [apiName, apiConfig] of Object.entries(appConfig.apis)) {
      const prefix = `${appName}.${apiName}`;

      // Validate API name
      if (!/^[a-z][a-z0-9_]*$/i.test(apiName)) {
        errors.push(`${prefix}: invalid API name`);
      }

      // Validate required fields
      if (!apiConfig.url) {
        errors.push(`${prefix}: url is required`);
      } else {
        try {
          new URL(apiConfig.url);
        } catch {
          errors.push(`${prefix}: invalid URL: ${apiConfig.url}`);
        }
      }

      if (!apiConfig.secret) {
        errors.push(`${prefix}: secret is required`);
      } else if (!/^[A-Z][A-Z0-9_]*$/.test(apiConfig.secret)) {
        warnings.push(`${prefix}: secret name should be UPPERCASE_WITH_UNDERSCORES`);
      }

      if (!apiConfig.method) {
        warnings.push(`${prefix}: method not specified, defaults to GET`);
      } else if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(apiConfig.method)) {
        errors.push(`${prefix}: invalid method: ${apiConfig.method}`);
      }

      // Validate GET params
      if (apiConfig.method === 'GET' && apiConfig.params) {
        if (!Array.isArray(apiConfig.params)) {
          errors.push(`${prefix}: params must be an array`);
        }
      }

      // Validate POST body fields
      if (['POST', 'PUT', 'PATCH'].includes(apiConfig.method) && apiConfig.bodyFields) {
        if (!Array.isArray(apiConfig.bodyFields)) {
          errors.push(`${prefix}: bodyFields must be an array`);
        }
      }

      // Validate header forwarding
      if (apiConfig.passHeaders !== undefined) {
        if (
          !Array.isArray(apiConfig.passHeaders) ||
          !apiConfig.passHeaders.every((h) => typeof h === 'string' && h)
        ) {
          errors.push(`${prefix}: passHeaders must be an array of header names`);
        }
      }

      // Validate credentials mode
      if (apiConfig.credentials !== undefined && typeof apiConfig.credentials !== 'boolean') {
        errors.push(`${prefix}: credentials must be a boolean`);
      }

      // Validate cookie passthrough
      if (apiConfig.passCookies !== undefined && typeof apiConfig.passCookies !== 'boolean') {
        errors.push(`${prefix}: passCookies must be a boolean`);
      }

      // Validate publishing (token secret name)
      if (
        appConfig.publish !== undefined &&
        (typeof appConfig.publish !== 'string' || !appConfig.publish)
      ) {
        errors.push(`${appName}: publish must be a non-empty string (secret name)`);
      }
      if (appConfig.publish && apiName === 'publish') {
        errors.push(`${appName}: API name "publish" is reserved for publishing`);
      }

      // Validate secret placement
      if (apiConfig.auth !== undefined) {
        const { in: authIn, name } = apiConfig.auth || {};
        if (!['query', 'header', 'body'].includes(authIn) || typeof name !== 'string' || !name) {
          errors.push(`${prefix}: auth must be { in: 'query' | 'header' | 'body', name: string }`);
        }
      }

      // Validate cache
      if (apiConfig.cache !== undefined) {
        if (typeof apiConfig.cache !== 'number' || apiConfig.cache < 0) {
          errors.push(`${prefix}: cache must be a positive number`);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Get list of apps from config
 */
export function listApps(config) {
  if (!config) return [];
  return Object.keys(config);
}

/**
 * Get app configuration
 */
export function getApp(config, appName) {
  if (!config) return null;
  return config[appName] || null;
}

/**
 * Add or update app in config
 */
export function setApp(config, appName, appConfig) {
  return {
    ...config,
    [appName]: appConfig,
  };
}

/**
 * Remove app from config
 */
export function removeApp(config, appName) {
  const newConfig = { ...config };
  delete newConfig[appName];
  return newConfig;
}

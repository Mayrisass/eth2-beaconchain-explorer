#!/usr/bin/env node
/**
 * Build script to bundle Vercel Analytics for static inclusion
 * This creates a standalone JavaScript file that can be included in HTML templates
 */
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = join(__dirname, '..');

// Read the Vercel Analytics source
const analyticsSource = readFileSync(
  join(projectRoot, 'node_modules/@vercel/analytics/dist/index.mjs'),
  'utf-8'
);

// Create the output directory if it doesn't exist
try {
  mkdirSync(join(projectRoot, 'static/js'), { recursive: true });
} catch (err) {
  // Directory might already exist
}

// Create a wrapper that auto-initializes analytics
const bundledScript = `/**
 * Vercel Web Analytics - Auto-injected version
 * Generated from @vercel/analytics v2.0.1
 * This file is auto-generated. Do not edit manually.
 */
(function() {
  'use strict';
  
  ${analyticsSource}

  // Auto-inject analytics when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function() {
      if (typeof inject === 'function') {
        inject();
      }
    });
  } else {
    if (typeof inject === 'function') {
      inject();
    }
  }
})();
`;

// Write the bundled file
writeFileSync(
  join(projectRoot, 'static/js/vercel-analytics.js'),
  bundledScript,
  'utf-8'
);

console.log('✓ Vercel Analytics bundled successfully to static/js/vercel-analytics.js');

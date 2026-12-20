# Vercel Web Analytics Setup

This document describes the Vercel Web Analytics integration for the eth2-beaconchain-explorer project.

## Overview

Vercel Web Analytics has been successfully installed and configured to provide privacy-friendly, real-time traffic insights for the beaconcha.in explorer.

## Installation Date

December 13, 2026

## Package Information

- **Package**: `@vercel/analytics`
- **Version**: 2.0.1
- **Location**: Listed in `package.json` dependencies

## Implementation Details

### Files Modified

1. **package.json**
   - Added `@vercel/analytics` v2.0.1 to dependencies
   - Updated `package-lock.json` with the new package and its dependencies

2. **templates/layout.html**
   - Added analytics initialization script in the `<head>` section
   - Script is loaded via `/js/analytics-init.js`

### Files Created

1. **static/js/analytics-init.js**
   - Initializes the Vercel Web Analytics tracking queue
   - Dynamically loads the Vercel insights script from `/_vercel/insights/script.js`
   - Uses the recommended vanilla JavaScript approach for server-rendered HTML applications

2. **static/js/vercel-analytics.mjs**
   - Core analytics module from `@vercel/analytics` package
   - Copied from `node_modules/@vercel/analytics/dist/index.mjs`
   - Available as a backup implementation method if needed

## How It Works

1. When a page loads, `analytics-init.js` runs immediately
2. It creates a queue function `window.va()` to collect analytics events
3. It dynamically loads Vercel's insights script from `/_vercel/insights/script.js`
4. The script tracks page views and custom events automatically
5. All tracking is privacy-friendly and doesn't use cookies

## Enabling Analytics on Vercel

To enable Web Analytics for this project:

1. Go to your [Vercel Dashboard](https://vercel.com/dashboard)
2. Select your project
3. Navigate to the "Analytics" tab
4. Click "Enable Web Analytics"
5. Deploy your application

After deployment, Vercel will automatically serve the tracking script at `/_vercel/insights/script.js`.

## Verification

After deployment to Vercel, you can verify the analytics are working by:

1. Opening your browser's Developer Tools
2. Going to the Network tab
3. Visiting any page on your site
4. Looking for a request to `/_vercel/insights/view` or similar endpoints
5. Checking the Analytics dashboard in your Vercel project

## Development Mode

The analytics script automatically detects development mode and will not track data during local development. This prevents polluting your analytics with development traffic.

## Browser Compatibility

The implementation uses standard JavaScript that works across all modern browsers:
- Chrome/Edge (Chromium-based)
- Firefox
- Safari
- Mobile browsers

## Privacy

Vercel Web Analytics is designed with privacy in mind:
- No cookies are used
- Data is anonymized
- Compliant with privacy regulations (GDPR, CCPA, etc.)
- No personal information is collected without consent

## Troubleshooting

If analytics aren't working:

1. **Verify Vercel Dashboard**: Ensure Web Analytics is enabled in your Vercel project settings
2. **Check Deployment**: The analytics only work on Vercel deployments, not in local development
3. **Browser Console**: Look for any JavaScript errors that might prevent the script from loading
4. **Network Tab**: Verify that requests to `/_vercel/insights/*` are being made
5. **Ad Blockers**: Some ad blockers may block analytics scripts - test in an incognito window

## Maintenance

The analytics integration requires minimal maintenance:

- The `@vercel/analytics` package is managed via npm and can be updated with:
  ```bash
  npm update @vercel/analytics
  ```
- After updating, re-run the build process to ensure compatibility
- The initialization script (`analytics-init.js`) is self-contained and shouldn't need changes

## Custom Events (Future Enhancement)

If you want to track custom events in the future, you can use the `window.va()` function:

```javascript
// Track a custom event
window.va('event', {
  name: 'button_click',
  data: {
    button_id: 'subscribe'
  }
});
```

## References

- [Vercel Web Analytics Documentation](https://vercel.com/docs/analytics)
- [Vercel Analytics Quickstart](https://vercel.com/docs/analytics/quickstart)
- [@vercel/analytics Package](https://www.npmjs.com/package/@vercel/analytics)

## Notes

- This implementation follows the vanilla JavaScript approach recommended by Vercel for server-rendered applications
- The script is loaded with `defer` to avoid blocking page rendering
- The analytics queue pattern ensures no events are lost before the main script loads
- All JavaScript files have been formatted with Prettier to match the project's code style

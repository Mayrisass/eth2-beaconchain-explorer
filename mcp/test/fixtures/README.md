# Recorded API fixtures

These fixtures are **real** responses from a beaconcha.in API host, recorded with:

```bash
cd mcp
npm run record:fixtures                    # uses https://beaconcha.in
BEACONCHAIN_API_URL=https://hoodi.beaconcha.in npm run record:fixtures
npm run record:fixtures -- --only slot     # subset
```

Recording needs network access to the API host, which restricted build sandboxes
usually do not have. Run it on a machine or CI job that can reach the explorer
(the `Record API fixtures` workflow does this on demand), then commit the JSON
files. `test/fixtures.test.js` replays them offline: each payload must come from a
documented endpoint, survive the result formatter unchanged, and keep the fields
the tools document. Without fixtures those tests skip.

Do not commit handcrafted or mocked payloads here - a fixture that was never real
cannot detect an upstream change.

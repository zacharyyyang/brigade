// Where the computer's Chrome may be, for the scripts that render pages with it (design-shot.ts,
// widget-check.ts). BRIGADE_CHROME first, when set.
import { WINDOWS_CHROMES } from './windows.js'

export const CHROMES = [
  process.env.BRIGADE_CHROME,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ...WINDOWS_CHROMES,
]

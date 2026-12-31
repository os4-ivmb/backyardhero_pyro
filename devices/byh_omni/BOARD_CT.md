# Omni BOARD_CT detection

The v57 development build reads eight 13-bit samples at boot, with a 2 ms
delay after each. The role and board count stay fixed until restart. The
receiver and [bench sketch](../omni_board_ct/README.md) use the same
[thresholds](omni_board_sense.h). These values come from **one v12 Omni**,
chip A6DDEBDB5110. Other PCB revisions and power sources need verification.

| Setup | Required readings | Result |
| --- | --- | --- |
| End cap directly on Omni | All 0–64 | Switchless base, USB or WiFi (v60) |
| 470 Ω DMX ID | All 350–575 | DMX receiver, zero cues |
| Capped cue chain | All 700–5589 | Receiver, count from the integer average below |
| Promoter, open, or unterminated chain | All 7000–8191 | Existing dongle or hub selection |
| Any other window | Outside or across the above ranges | Receiver with zero usable cues |

All three high-band setups saturated at 8191 on every reading. An open
connection does not establish that a promoter is present. A short can look
like the end cap. The loose 470 Ω resistor measured 450–470, mean 459.20.
The previous 15 kΩ reference measured 6114–6140 and no longer selects DMX.
Older firmware can count the 470 Ω ID as a cue module.

## Capped chains

| Detected modules | Average ADC, inclusive | Reference mean | Available cues |
| ---: | ---: | ---: | ---: |
| 1 | 700–1300 | 919.09 | 8 |
| 2 | 1301–2003 | 1682.68 | 16 |
| 3 | 2004–2604 | 2325.71 | 24 |
| 4 | 2605–3125 | 2882.95 | 32 |
| 5 | 3126–3580 | 3370.16 | 40 |
| 6 | 3581–3979 | 3791.55 | 48 |
| 7 | 3980–4331 | 4167.32 | 56 |
| 8 | 4332–4641 | 4497.80 | 64 |
| 9 | 4642–4916 | ~4787 estimated | 64 |
| 10 | 4917–5163 | ~5047 estimated | 64 |
| 11 | 5164–5386 | ~5281 estimated | 64 |
| 12 | 5387–5589 | 5493.27 with a 12 kΩ resistor | 64 |

The first seven boundaries use the gaps between measured eight-sample
averages. The boundary above eight modules and all higher limits are
**provisional**. Each module adds a nominal 1 kΩ. Fitting a divider to the
eight-module mean and the 12 kΩ reference gives approximately
`ADC(n) = 9856.01 × n / (9.53036 + n)`. The remaining cuts use the
midpoints between successive estimates, including a projected thirteenth
point only to bound the twelve-module range. Check actual capped chains
from eight through twelve at startup and after settling before release.

## Reporting and limits

On a receiver, USB `GETID` reports `BOARDS` and `CUES`. The existing
receiver configuration fields `nb` and `ca` carry the same values. For
example, a ten-module chain reports `BOARDS=10 CUES=64`. The host should
use `ca` for capacity. The first eight modules nearest the Omni are the
only addressable ones. Continuity and LED counts also stop at eight.

The firmware keeps output-enable off during detection. The clock shared
with DMX DRIVE stays low until the role is known. Cue output writes span
twelve bytes, with four leading zero bytes for modules 9–12. This clears
the tail on each latch, including after earlier frames. See the
[74HC595 shift and storage register description](https://assets.nexperia.com/documents/data-sheet/74HC_HCT595.pdf).
Verify the clock, latch, output-enable and tail on unloaded hardware.

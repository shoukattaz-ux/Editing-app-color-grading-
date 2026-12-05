# Operation reference

_Generated from `backend/evp/registry.py` by `backend/scripts/gen_docs.py` — do not edit by hand._

## `chroma_key` — Chroma Key

Key out a solid colour (green/blue screen) and composite on a background colour or the next replacement.

◆ = can be keyframed (animated over time).

Timeline track: **effects** · provides an alpha layer for `background_replacement`

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `amount` | number | `1.0` | 0.0 … 1.0 x | Master amount: how much of the removal applies. 1.0 = fully removed, 0 = the original footage (the removal is mixed out), in between = a cross-fade between the two. For a transparent export it is the matte strength. |
| `key_color` | color | `#00ff00` |  | Colour to remove: '#rrggbb', 'green' or 'blue'. |
| `similarity` ◆ | number | `0.12` | 0.01 … 1.0 | How close a pixel must be to the key colour to become transparent. |
| `blend` ◆ | number | `0.08` | 0.0 … 1.0 | Soft transition between keyed and kept pixels. |
| `spill_suppression` | boolean | `True` |  | Remove green/blue colour cast from the subject's edges. |
| `spill_strength` ◆ | number | `0.5` | 0.0 … 1.0 | Despill mix strength. |
| `edge_erode` | integer | `0` | 0 … 10 px | Shrink the matte to remove fringe. |
| `edge_feather` | number | `0.0` | 0.0 … 20.0 px | Gaussian softening of the matte edge. |
| `background_color` | color | `#000000` |  | Fill used when no background_replacement consumes this key. |

## `matte_mask` — Garbage / Keep Mask

Correct a key by hand with a shape. Garbage = this area is always removed (lights, stands, the edge of the screen). Keep = this area is always kept (a face or shirt the key made see-through). Applies to the keying operation(s) it overlaps (or the one in depends_on); coordinates are fractions of the frame (0-1, x/y from the top-left), so they work at any resolution.

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `mode` | enum | `garbage` | garbage, keep | garbage = always removed; keep = always kept. |
| `shape` | enum | `rect` | rect, ellipse, polygon | rect and ellipse use x, y, width, height; polygon uses `polygon`. |
| `x` | number | `0.0` | 0.0 … 1.0 | [rect, ellipse] left edge, fraction of the frame width. |
| `y` | number | `0.0` | 0.0 … 1.0 | [rect, ellipse] top edge, fraction of the frame height. |
| `width` | number | `0.15` | 0.0 … 1.0 | [rect, ellipse] width, fraction of the frame width. |
| `height` | number | `1.0` | 0.0 … 1.0 | [rect, ellipse] height, fraction of the frame height. |
| `polygon` | points |  |  | [polygon] 3 to 64 corner points [[x, y], ...], each 0-1 (fractions of the frame). |
| `feather` | number | `6.0` | 0.0 … 60.0 px at 1080p | Soft edge of the shape, so the correction blends in. |
| `invert` | boolean | `False` |  | Apply the mask OUTSIDE the shape instead of inside (e.g. garbage everything except the area around the person). |

## `background_removal` — Background Removal

Remove the background. 'ai' works on ordinary footage (no green screen) using the Robust Video Matting model; 'chroma' keys a green/blue screen.

◆ = can be keyframed (animated over time).

Timeline track: **effects** · provides an alpha layer for `background_replacement`

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `amount` | number | `1.0` | 0.0 … 1.0 x | Master amount: how much of the removal applies. 1.0 = fully removed, 0 = the original footage (the removal is mixed out), in between = a cross-fade between the two. For a transparent export it is the matte strength. |
| `mode` | enum | `chroma` | chroma, ai, screen | 'screen' = professional green/blue-screen key (hair-level partial transparency, automatic screen colour, uneven lighting, clean edges; no model); 'ai' = person matting without green screen (downloads a 15 MB model on first use); 'chroma' = simple colour key. |
| `auto_screen` | boolean | `True` |  | [screen] Find the screen colour automatically (and follow it over time). Off = use key_color. |
| `fill_holes` | boolean | `False` |  | [screen] Fill tiny enclosed see-through spots inside the subject (key noise on green-ish clothing). Off by default: in dense hair it can fill real gaps between strands. |
| `edge_shrink` | number | `0.0` | 0.0 … 5.0 px | [screen] Pull the matte edge inward to remove a remaining fringe. |
| `edge_soften` | number | `0.0` | 0.0 … 10.0 px | [screen] Soften the matte edge. |
| `hair_detail` | number | `0.0` | 0.0 … 1.0 | [screen] HAIR DETAIL: also run the AI matting model and let it RESTORE what the key lost in a band around the subject's edge (dark or green-tinted strands, dropouts). It can only add: the key's crisp strands are never softened, the AI's wider halo over pure screen never comes in, and a frame where the AI does not find the same person uses the plain key. On clean footage the result is almost identical to the plain key. 0 = off. Downloads a 15 MB model on first use and is slower (it runs the network on every frame). |
| `hair_width` | number | `16.0` | 2.0 … 60.0 px at 1080p | [screen, hair_detail] How far from the edge (outside, and a little inside) the AI may restore strands. Wider catches stray strands further out; narrower trusts the key more. |
| `strand_boost` | number | `0.0` | 0.0 … 1.0 | [screen] Lifts only THIN faint structures (fine curls, loose strands, curl ends that are blurred or half hidden in the screen) so they stay visible instead of fading in and out; the solid body is unchanged. Works without any AI model. Use 0.6-1 for curly or thin hair. 0 = off. |
| `clean_plate_asset_id` | asset |  |  | [screen] CLEAN PLATE: a recording (or picture) of the EMPTY screen with the same camera, framing and lighting. The keyer then knows the screen pixel by pixel (wrinkles, folds, hot spots, shadow bands) instead of guessing, which gives much cleaner edges. Only the slow brightness drift is corrected; if it does not fit a frame (camera moved) that frame uses the normal estimate. |
| `clean_plate_strength` | number | `1.0` | 0.0 … 1.0 | [screen] How much of the clean plate to use (1 = fully, 0 = ignore it). |
| `temporal_smooth` | number | `0.5` | 0.0 … 1.0 | [screen] Calm edge flicker on still parts of the picture; moving edges pass through unsmoothed. |
| `model` | enum | `rvm` | rvm | [ai] Matting model. rvm = Robust Video Matting (GPL-3.0), hair-level detail, temporally stable. |
| `detail` | enum | `fast` | fast, balanced, high | [ai] Network resolution. fast is the most robust on busy/patterned backgrounds; balanced/high resolve finer hair on plain backgrounds but are slower and can pick up background texture. |
| `matte_threshold` | number | `0.03` | 0.0 … 0.5 | [ai, screen] Alpha below this becomes fully transparent (removes faint background haze). |
| `solidity` | number | `0.0` | 0.0 … 1.0 | [ai, screen] Make partly see-through areas inside the person solid: motion-blurred hands, fine fabric. 0 = natural (default); 0.4-0.7 fixes see-through fingers; higher makes hair edges harder. |
| `despeckle` | boolean | `True` |  | [ai, screen] Remove background blobs that are not connected to the person. |
| `edge_color_fix` | boolean | `True` |  | [ai, screen] Replace old-background colour in soft hair edges with the estimated foreground colour (removes halos). |
| `quality` | enum | `high` | draft, standard, high | [chroma] Higher = more edge processing. |
| `edge_refinement` | boolean | `True` |  | [chroma] Erode + feather the matte edge. |
| `key_color` | color | `#00ff00` |  | Colour to remove: '#rrggbb', 'green' or 'blue'. |
| `similarity` ◆ | number | `0.12` | 0.01 … 1.0 | How close a pixel must be to the key colour to become transparent. |
| `blend` ◆ | number | `0.08` | 0.0 … 1.0 | Soft transition between keyed and kept pixels. |
| `spill_suppression` | boolean | `True` |  | Remove green/blue colour cast from the subject's edges. |
| `spill_strength` ◆ | number | `0.5` | 0.0 … 1.0 | Despill mix strength. |
| `background_color` | color | `#000000` |  | Fill used when no background_replacement consumes this removal. |

## `background_replacement` — Background Replacement

Place the keyed subject over an image, video or solid colour. Needs an alpha source (chroma_key/background_removal).

◆ = can be keyframed (animated over time).

Timeline track: **background**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `asset_id` | asset |  |  | Background asset. Omit to use `color`. |
| `color` | color | `#000000` |  | Solid background if no asset_id. |
| `fit` | enum | `cover` | cover, contain, stretch |  |
| `scale` ◆ | number | `1.0` | 0.1 … 4.0 | Additional zoom on the background. |
| `offset_x` ◆ | number | `0.0` | -1.0 … 1.0 | Horizontal shift as fraction of frame width. |
| `offset_y` ◆ | number | `0.0` | -1.0 … 1.0 | Vertical shift as fraction of frame height. |
| `blur` | number | `0.0` | 0.0 … 50.0 px | Gaussian background blur (fake depth of field). |
| `brightness` ◆ | number | `0.0` | -1.0 … 1.0 | Background brightness to match the subject. |
| `saturation` ◆ | number | `1.0` | 0.0 … 3.0 | Background saturation to match the subject. |
| `subject_scale` | number | `1.0` | 0.3 … 2.5 | Resize the keyed subject (1 = as filmed). Above 1 is safe; below 1 reveals the footage's own frame edge where the person touches it (shoulders), see SUBJECT_EDGE_VISIBLE. |
| `subject_x` | number | `0.0` | -1.0 … 1.0 | Move the subject sideways, fraction of frame width. |
| `subject_y` | number | `0.0` | -1.0 … 1.0 | Move the subject up (-) or down (+), fraction of frame height. |
| `subject_anchor` | enum | `bottom` | bottom, center | Point that stays put when the subject is resized. 'bottom' keeps the cut-off shoulders on the frame's bottom edge. |
| `shadow` | number | `0.0` | 0.0 … 1.0 | Opacity of a soft cast shadow of the subject on the background (0 = off). |
| `shadow_blur` | number | `28.0` | 1.0 … 100.0 px at 1080p | Softness of the shadow; bigger = a wall further behind the subject. |
| `shadow_dx` | number | `0.03` | -0.3 … 0.3 | Shadow offset sideways, fraction of frame width (opposite the key light). |
| `shadow_dy` | number | `0.02` | -0.3 … 0.3 | Shadow offset downward, fraction of frame height. |
| `floor_y` | number |  | 0.0 … 1.0 | [reflection, contact shadow] Where the floor is, as a fraction of the frame height from the top. Empty = automatic: the lowest point of the subject on the middle frame. If the subject is cut off by the bottom of the frame there is no floor in view and both effects are skipped. |
| `reflection` | number | `0.0` | 0.0 … 1.0 | Floor reflection: the subject mirrored about the floor line, fading with distance. 0 = off. |
| `reflection_length` | number | `0.25` | 0.05 … 0.8 | [reflection] How far down the reflection reaches, as a fraction of the frame height. |
| `reflection_blur` | number | `6.0` | 0.0 … 40.0 px at 1080p | [reflection] Softness of the reflection (a polished floor is sharp, a matte floor blurry). |
| `contact_shadow` | number | `0.0` | 0.0 … 1.0 | Contact shadow: a tight dark blob under the feet, made from the lowest slice of the subject, so it follows every step. 0 = off. |
| `contact_height` | number | `0.03` | 0.005 … 0.2 | [contact shadow] How tall a slice of the subject (above the floor line) makes the shadow, as a fraction of the frame height. |
| `contact_blur` | number | `10.0` | 1.0 … 60.0 px at 1080p | [contact shadow] Softness; wider and softer for a diffuse light, tighter for a hard one. |

## `layer` — Second Object

A SECOND OBJECT in the scene: a video or a picture shot on a green screen (a dinosaur, a prop, another person). The app removes its green screen itself, then places it in the scene (position, size, rotation, flip, opacity) behind or in front of the main subject. It needs a background replacement, and it can have its own colour grade (a Color Grading set to 'apply to' this object). A video loops; a picture stays still.

◆ = can be keyframed (animated over time).

Timeline track: **layers**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `asset_id` | asset (required) |  |  | The object's video or picture (shot on a green screen). Import it in the Media bin. |
| `key` | boolean | `True` |  | Remove the screen colour. Turn it off for a picture that has no screen to remove. |
| `key_color` | color | `#00ff00` |  | The screen colour to remove: '#rrggbb', 'green' or 'blue'. |
| `similarity` | number | `0.12` | 0.01 … 1.0 | How close a pixel must be to the screen colour to become transparent. |
| `blend` | number | `0.08` | 0.0 … 1.0 | Soft transition between removed and kept pixels. |
| `spill_suppression` | boolean | `True` |  | Remove the green / blue colour cast from the object's edges. |
| `spill_strength` | number | `0.7` | 0.0 … 1.0 | Despill strength (0.7 removes the green fringe of most footage). |
| `edge_erode` | integer | `0` | 0 … 10 px | Shrink the cut-out to remove a fringe. |
| `edge_feather` | number | `0.6` | 0.0 … 20.0 px | Soften the edge of the cut-out (a little softness hides the keying line). |
| `x` ◆ | number | `0.0` | -1.5 … 1.5 | Move the object sideways (fraction of the frame width; 0 = centred). |
| `y` ◆ | number | `0.0` | -1.5 … 1.5 | Move the object up (-) or down (+) (fraction of the frame height). |
| `scale` ◆ | number | `0.5` | 0.02 … 4.0 | Size of the object (1 = it fits the whole frame). |
| `rotation` ◆ | number | `0.0` | -180.0 … 180.0 deg | Rotate the object (clockwise). |
| `flip` | boolean | `False` |  | Mirror the object left to right. |
| `anchor` | enum | `bottom` | bottom, center | The point x and y are measured from: 'bottom' puts the object's feet on the bottom of the frame, 'center' centres it. |
| `opacity` ◆ | number | `1.0` | 0.0 … 1.0 | Transparency of the object (1 = solid). |
| `order` | enum | `behind` | behind, front | behind = between the background and the main subject; front = in front of the main subject. |
| `shadow` | number | `0.0` | 0.0 … 1.0 | A soft shadow cast by the object onto the scene behind it (0 = none). |
| `shadow_blur` | number | `28.0` | 1.0 … 120.0 px | How soft the shadow is. |
| `shadow_dx` | number | `0.03` | -0.5 … 0.5 | How far the shadow falls sideways (fraction of the frame width). |
| `shadow_dy` | number | `0.02` | -0.5 … 0.5 | How far the shadow falls down (fraction of the frame height). |
| `ambient_match` | number | `0.0` | 0.0 … 1.0 | The scene's colour falls on the object (its light colour is picked up from the background behind it), so it belongs to the scene. |
| `light_wrap` | number | `0.0` | 0.0 … 1.0 | The scene's light wraps around the object's edges, which removes the 'cut-out' look. |

## `color_grading` — Color Grading

Exposure, contrast, tone, white balance, saturation, LGG, RGB curves, LUT, presets.

◆ = can be keyframed (animated over time).

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `amount` | number | `1.0` | 0.0 … 1.5 x | Master amount. 1.0 = the effect as set below, 0 = the original footage (the effect is mixed out), above 1 = pushed further. The sliders below keep their own values. |
| `auto_enhance` | number | `0.0` | 0.0 … 1.5 | AUTO ENHANCE master slider: the clip is measured (haze, colour cast, exposure, contrast, colourfulness) and the matching corrections - dehaze, blacks, whites, highlights, exposure, contrast, white balance, vibrance, clarity, texture - are applied together. 0 = off, 1 = the measured correction, 1.5 = pushed further. Your own sliders in this Color Grading add on top. |
| `cinematic` | number | `0.0` | 0.0 … 1.5 | CINEMATIC LOOK: a real film grade in one control - filmic tone curve (soft lifted blacks, rolled-off highlights), colour by hue (skin stays warm, greens toward teal, magentas / blues calmed), split tone with brightness preserved, restrained saturation, vignette and fine film grain. 0 = off, 1 = the full look, 1.5 = stronger. |
| `cinematic_style` | enum | `teal_orange` | teal_orange, moody, golden, bleach | [cinematic] teal_orange = the blockbuster look (teal shadows, warm skin); moody = darker, muted, cold shadows; golden = warm golden-hour film; bleach = low-saturation, high-contrast bleach bypass. |
| `letterbox` | enum | `none` | none, 2.39, 2.0, 1.85 | Black cinema bars top and bottom so the picture shows at this aspect ratio (2.39 = anamorphic widescreen). Applies where this grade runs. |
| `apply_to` | enum | `both` | both, subject, background | Where this grade (and its auto_enhance) applies: both = the whole picture; subject = only the keyed person / object (its cut-out is untouched, the background never changes); background = only the picture behind the subject. subject / background need a background_replacement. |
| `layer_id` | string | `` |  | Grade ONLY this second object: the id of a Second Object (layer). Empty = use 'apply_to'. The object's own cut-out is untouched. |
| `same_as` | string | `` |  | Use the settings of another Color Grading (its id) as this grade's own, so one grade can drive several parts of the picture (for example the main subject and a second object). Only 'amount', 'apply_to', 'layer_id' and this field stay this effect's own. Empty = its own settings. |
| `enhance_style` | enum | `crisp` | natural, crisp, vivid | [auto_enhance] natural = gentle, keeps the mood; crisp = clean, cool and sharp (a clear-day look); vivid = more colour and punch. |
| `preset` | enum | `none` | none, cinematic_teal_orange, warm_film, cool_blue, bleach_bypass, faded_matte, high_contrast_bw | Starting look; individual controls are applied on top. |
| `exposure` ◆ | number | `0.0` | -3.0 … 3.0 EV | Exposure compensation in stops. |
| `contrast` ◆ | number | `1.0` | 0.0 … 3.0 | 1.0 = unchanged. |
| `brightness` ◆ | number | `0.0` | -1.0 … 1.0 |  |
| `highlights` ◆ | number | `0.0` | -1.0 … 1.0 | Lift (+) or pull down (-) highlights. |
| `shadows` ◆ | number | `0.0` | -1.0 … 1.0 | Lift (+) or crush (-) shadows. |
| `whites` ◆ | number | `0.0` | -1.0 … 1.0 |  |
| `blacks` ◆ | number | `0.0` | -1.0 … 1.0 |  |
| `temperature` ◆ | number | `0.0` | -100.0 … 100.0 | -100 cool (blue) ... +100 warm (orange). |
| `tint` ◆ | number | `0.0` | -100.0 … 100.0 | -100 green ... +100 magenta. |
| `saturation` ◆ | number | `1.0` | 0.0 … 3.0 | 1.0 = unchanged. |
| `vibrance` ◆ | number | `0.0` | -2.0 … 2.0 |  |
| `gamma` ◆ | number | `1.0` | 0.1 … 5.0 |  |
| `texture` | number | `0.0` | -1.0 … 1.0 | Fine/medium detail on the brightness only (skin pores, fabric, hair): + sharpens it, - smooths it. Colour is untouched. Between sharpen (finest) and clarity (broad). |
| `clarity` | number | `0.0` | -1.0 … 1.0 | Broad local contrast on the brightness only (punch, depth): + adds it, - softens it to a dreamy look. Wider than texture; colour is untouched. |
| `dehaze` | number | `0.0` | -1.0 … 1.0 | + removes a milky veil (deeper blacks, more contrast and colour in hazy areas), - adds haze. A global approximation: one curve for the whole frame, not a per-pixel haze map. |
| `lift` | points |  |  | [r,g,b] each -1..1. Lift: out = in + lift*(1-in): moves the black point per channel, white stays. Equal values = brightness of the shadows; unequal = colour cast in the shadows (colour wheel). |
| `gamma_rgb` | points |  |  | [r,g,b] each -1..1. Gamma: out = in ** 2**(-gamma): bends the midtones per channel, black and white stay (+ brightens). Colour wheel for the midtones. |
| `gain` | points |  |  | [r,g,b] each -1..1. Gain: out = in * (1+gain): scales per channel, black stays. Colour wheel for the highlights. |
| `curve_master` | points |  |  | Master curve control points [[x,y],...] in 0..1. |
| `curve_red` | points |  |  | Red curve control points [[x,y],...] in 0..1. |
| `curve_green` | points |  |  | Green curve control points [[x,y],...] in 0..1. |
| `curve_blue` | points |  |  | Blue curve control points [[x,y],...] in 0..1. |
| `lut_asset_id` | asset |  |  | A .cube/.3dl LUT asset to apply. |
| `lut_intensity` | number | `1.0` | 0.0 … 1.0 | Blend between graded-without-LUT and LUT. |

## `studio_look` — Studio Look

One-step 'real studio' finish. With a background_replacement it first integrates the subject into the new scene (the background's colour falls on the subject, its light wraps around the edges, slight depth of field), then grades the whole composite (S-curve, split-tone, highlight glow, vignette, local contrast, film grain). Without a replacement only the global grade runs. Pick a preset; any control you set overrides it.

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `amount` | number | `1.0` | 0.0 … 1.5 x | Master amount. 1.0 = the effect as set below, 0 = the original footage (the effect is mixed out), above 1 = pushed further. The sliders below keep their own values. |
| `preset` | enum | `studio_warm` | none, studio_warm, studio_cool, cinematic, clean_bright | Starting look. Controls you set override it; 'none' starts from nothing. |
| `light_master` | number | `1.0` | 0.0 … 1.5 x | MASTER LIGHT: one slider for all the lights of this effect. 1 = as set, 0 = every light off, above 1 = stronger. It scales the coloured lights and boxes, the ambient colour from the background, the light wrap, the light pattern and the glow without changing their own sliders. |
| `ambient_match` | number |  | 0.0 … 1.0 | [needs background_replacement] Subject picks up the background's colour cast, following where the light is in the scene. |
| `light_wrap` | number |  | 0.0 … 1.0 | [needs background_replacement] Background light spilling over the subject's edges - removes the 'cut-out' look. |
| `wrap_width` | number |  | 1.0 … 60.0 px at 1080p | [needs background_replacement] How far the light wrap reaches into the subject. |
| `depth` | number |  | 0.0 … 1.0 | [needs background_replacement] Extra background softness (depth of field) so the subject stands out. |
| `contrast` | number |  | 0.0 … 1.0 | S-curve strength. |
| `shadow_tint` | color |  |  | Colour pushed into the shadows (only its hue matters). |
| `highlight_tint` | color |  |  | Colour pushed into the highlights (only its hue matters). |
| `tint_amount` | number |  | 0.0 … 1.0 | Strength of the split-tone. |
| `glow` | number |  | 0.0 … 1.0 | Soft bloom around bright areas (lamps, screens). |
| `glow_threshold` | number |  | 0.3 … 0.95 | Brightness above which the glow starts. |
| `glow_radius` | number |  | 1.0 … 60.0 px at 1080p | Glow spread. |
| `vignette` | number |  | 0.0 … 1.0 | Darken the frame edges. |
| `clarity` | number |  | 0.0 … 1.0 | Local contrast (mid-frequency sharpening). |
| `grain` | number |  | 0.0 … 1.0 | Fine film grain; also hides banding and the 'digital' look of a composite. |
| `saturation` | number |  | 0.5 … 1.5 | Overall saturation. |
| `auto_match` | number | `0.0` | 0.0 … 1.0 | Measure the background (and the subject) and set the controls you did not set yourself, the way a colourist reads a scene: light and shadow colours, which side the light comes from (drives the cast shadow), contrast, saturation, glow, vignette, depth, subject exposure, edge light. 0 = off, 1 = fully automatic. Your own values always win. The measured values are reported with the plan. |
| `subject_exposure` | number |  | -1.5 … 1.5 EV | [needs background_replacement] Brighten or darken only the subject to sit naturally in the scene. |
| `reference_asset_id` | asset |  |  | A reference picture whose overall colour and tone you want. The app measures how the finished frame differs from it (per colour channel, mid-point frame of the look's range) and adds the correction as RGB curves. It matches colour and tone only - not content, framing or lighting direction. |
| `reference_strength` | number | `0.8` | 0.0 … 1.0 | How much of the measured correction to apply. |
| `camera_match` | number | `0.0` | 0.0 … 1.0 | [needs background_replacement] CAMERA MATCH: measure how the camera 'saw' the subject and the background (sharpness, grain, black level) and make the subject match the scene, so it does not look pasted on. 0 = off, 1 = the measured correction. Controls you set below always win. |
| `match_softness` | number |  | -3.0 … 6.0 px at 1080p | [needs background_replacement] Blur (+) or sharpen (-) the SUBJECT only (its edge too). Automatic with camera_match. |
| `subject_grain` | number |  | 0.0 … 2.0 | [needs background_replacement] Film grain / sensor noise added to the subject only (1.0 = about 4.6 levels of noise). Automatic with camera_match when the background is grainier. |
| `background_grain` | number |  | 0.0 … 2.0 | [needs background_replacement] Grain added to the background only, so a clean picture gets the noise of the footage. Automatic with camera_match when the footage is grainier. |
| `match_blacks` | number |  | -0.25 … 0.25 | [needs background_replacement] Move the SUBJECT's black point to the scene's: + lifts blacks (a milky / faded background), - deepens them. Automatic with camera_match. |
| `light_pattern` | number | `0.0` | 0.0 … 1.0 | [needs background_replacement] LIGHT PATTERN: moving ripple light (caustics, like sun through water) projected onto the SUBJECT only, so it is lit by the same light as the scene. 0 = off. The pattern is generated; or use your own with light_pattern_asset_id. |
| `light_pattern_scale` | number | `1.0` | 0.3 … 3.0 | [light_pattern] Size of the ripples (1 = about nine cells across the frame; larger = bigger, calmer ripples). |
| `light_pattern_speed` | number | `1.0` | 0.0 … 3.0 | [light_pattern] How fast the ripples move (0 = a still pattern). |
| `light_pattern_falloff` | number | `0.6` | 0.0 … 1.0 | [light_pattern] How much weaker the light is towards the bottom of the frame (it comes from above): 0 = even, 1 = nothing at the bottom. |
| `light_pattern_style` | enum | `ripples` | ripples, solid, particles | [light_pattern] ripples = a moving web of thin bright lines (caustics); solid = hard-edged moving patches of light (dappled light); particles = drifting glints / dust / bubbles of light. |
| `light_pattern_color` | color | `#ffffff` |  | [light_pattern] Colour of the light. White leaves the subject's own colours; any other colour tints the lit parts towards it (cyan, gold, warm white ...). |
| `light_pattern_color2` | color |  |  | [light_pattern] Optional second colour for the darker ground between the lit parts (e.g. a deep blue for a two-tone light). Empty = no tint there. |
| `light_pattern_spread` | number | `0.15` | 0.0 … 1.0 | [light_pattern] How far the light spreads: 0 = crisp lines / hard edges, 1 = a wide soft glow. |
| `light_pattern_warp` | number | `1.0` | 0.0 … 2.0 | [light_pattern, ripples / solid] How strongly the pattern bends and wobbles (0 = straight regular lines, 2 = heavily distorted water). |
| `light_pattern_on` | enum | `subject` | subject, background, both | [light_pattern] Where the light falls. subject (default) = only on the keyed subject: it can never appear on the background, even with a wide spread. background = only on the picture behind. both = on both. |
| `colour_light` | number | `0.0` | 0.0 … 1.0 | [needs background_replacement] COLOUR LIGHTS: stage-style coloured lights on the SUBJECT only (e.g. cyan from the left and magenta from the right, like a studio portrait with gels), fading across the subject, with a glow that hugs the edge facing each light. 0 = off. Never lands on the background. |
| `colour_light_color_a` | color | `#19b8ff` |  | [colour_light] Colour of light A (default cyan-blue). |
| `colour_light_side_a` | enum | `left` | left, right, top, bottom, off | [colour_light] Which side light A comes from (off = unused). |
| `colour_light_color_b` | color | `#b01cff` |  | [colour_light] Colour of light B (default magenta-purple). |
| `colour_light_side_b` | enum | `right` | left, right, top, bottom, off | [colour_light] Which side light B comes from (off = unused). |
| `colour_light_reach` | number | `0.5` | 0.0 … 1.0 | [colour_light] How far each light reaches across the subject (0 = only the near edge, 1 = across the whole subject, where the two colours mix). |
| `colour_light_place` | enum | `fixed` | fixed, follow, zone | [colour_light] Where the lights sit. fixed (default) = the zone is placed from the subject's size and position on the MIDDLE frame and stays put in the picture (a stage light); follow = the zone follows the subject through the clip (measured at up to 24 moments (about every quarter second) and smoothly interpolated), so the light stays on the subject wherever it goes; zone = the lights are confined to a rectangle YOU place (colour_light_zone_*) and nothing outside it is lit. |
| `colour_light_zone_x0` | number | `0.25` | 0.0 … 1.0 | [colour_light, place=zone] Left edge of your zone, as a fraction of the frame width. |
| `colour_light_zone_y0` | number | `0.1` | 0.0 … 1.0 | [colour_light, place=zone] Top edge of your zone, as a fraction of the frame height. |
| `colour_light_zone_x1` | number | `0.75` | 0.0 … 1.0 | [colour_light, place=zone] Right edge of your zone (fraction of the frame width; must be larger than colour_light_zone_x0). |
| `colour_light_zone_y1` | number | `0.9` | 0.0 … 1.0 | [colour_light, place=zone] Bottom edge of your zone (fraction of the frame height; must be larger than colour_light_zone_y0). |
| `colour_light_zone_soft` | number | `0.3` | 0.0 … 1.0 | [colour_light, place=zone] How softly the light fades out at the zone's edges (0 = a hard edge). |
| `colour_light_edge` | number | `0.6` | 0.0 … 1.0 | [colour_light] Extra glow along the subject's outline on the side facing each light (rim light on jaw, cheek and hair). 0 = none. |
| `colour_zones` | boxes |  |  | [colour_light] MANY BOXES: up to 6 extra coloured lights, each confined to its own rectangle (fractions of the frame: x0,y0,x1,y1) with its own colour, side (left/right/top/bottom), reach, intensity, edge softness 'follow' (true = the box travels with the subject; its rectangle is where it sits when the subject is in its middle-of-clip position) and 'scale' (with follow: the box also grows and shrinks with the subject's size). They are added to light A and B (set their side to 'off' to use boxes only). Only the subject is ever lit. |
| `light_pattern_asset_id` | asset |  |  | [light_pattern] Your own light pattern (a picture or a looping video: bright web / rays on a dark ground) instead of the generated ripples. |
| `fringe` | number | `0.0` | 0.0 … 4.0 px at 1080p | Colour fringing of a lens (lateral chromatic aberration): red and blue separate from green towards the frame edges, by this many pixels at the very edge, on the whole picture. |

## `video_enhancement` — Video Enhancement

Noise reduction, sharpening and basic stabilisation (classical algorithms; limited by source quality).

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `denoise` | number | `0.0` | 0.0 … 1.0 | hqdn3d strength. |
| `sharpen` | number | `0.0` | 0.0 … 2.0 | Unsharp-mask amount. |
| `stabilize` | boolean | `False` |  | Single-pass deshake. Modest results; fully-featured stabilisation is not claimed. |
| `stabilize_strength` | integer | `16` | 1 … 64 | Max shift in px searched by deshake. |

## `smart_hdr` — Smart HDR

Fixes backlit and high-contrast shots area by area: dark regions (a face in shadow, dark clothes) are brightened and bright regions (sky, a sunlit wall) are held back, while fine detail and colour are kept. Edge-aware, so no glowing halos around a person.

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `amount` | number | `0.7` | 0.0 … 1.0 | Overall strength (0 = off). |
| `shadows` | number | `0.6` | 0.0 … 1.0 | How much the dark regions are brightened. |
| `highlights` | number | `0.5` | 0.0 … 1.0 | How much the bright regions are held back (more sky / wall detail). |
| `size` | number | `0.5` | 0.0 … 1.0 | Size of the regions that are balanced: small = more local (more 'HDR' look), large = more natural. |

## `portrait_blur` — Portrait Mode (background blur)

Keeps the person sharp and blurs the REAL background behind them, like a portrait lens - no green screen needed. The person is found by the AI matting model; the background is blurred with the person masked out, so no halo.

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `blur` | number | `0.6` | 0.0 … 1.0 | How strongly the background is blurred (0 = sharp, 1 = very soft, like a wide-open lens). |
| `falloff` | number | `0.5` | 0.0 … 1.0 | Depth: background close to the person is a little less blurred than background far away, like a real lens (0 = the same blur everywhere). |
| `edge` | number | `0.3` | 0.0 … 1.0 | Softness of the transition between the sharp person and the blurred background (hair edges). |
| `model` | enum | `rvm` | rvm | Matting model that finds the person. |
| `detail` | enum | `fast` | fast, balanced, high | Network resolution of the person detection (fast is the most robust on busy backgrounds). |
| `matte_threshold` | number | `0.03` | 0.0 … 0.5 | Faint detections below this count as background. |
| `solidity` | number | `0.3` | 0.0 … 1.0 | Makes partly see-through parts of the person solid (so a moving hand stays sharp). |
| `despeckle` | boolean | `True` |  | Ignore small detections that are not connected to the person. |
| `edge_color_fix` | boolean | `True` |  | Between fine hair strands, use the person's estimated colour instead of the old sharp background, so the blur shows through the gaps. |

## `text_overlay` — Text Overlay

Draw static text.

◆ = can be keyframed (animated over time).

Timeline track: **overlay**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `text` | string (required) |  |  | Text to draw (max 500 chars). |
| `font_size` ◆ | integer | `48` | 8 … 400 |  |
| `color` | color | `#ffffff` |  |  |
| `x` ◆ | number | `0.5` | 0.0 … 1.0 | Horizontal anchor (fraction, centred). |
| `y` ◆ | number | `0.85` | 0.0 … 1.0 | Vertical anchor (fraction, centred). |
| `opacity` ◆ | number | `1.0` | 0.0 … 1.0 | Text opacity (keyframe it for fade in/out titles). |
| `box` | boolean | `True` |  | Draw a translucent box behind the text. |
| `box_opacity` ◆ | number | `0.5` | 0.0 … 1.0 |  |

## `audio_gain` — Audio Gain

Change volume over a range.

◆ = can be keyframed (animated over time).

Timeline track: **audio**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `gain_db` ◆ | number | `0.0` | -60.0 … 24.0 dB |  |
| `fade_in` | number | `0.0` | 0.0 … 30.0 s |  |
| `fade_out` | number | `0.0` | 0.0 … 30.0 s |  |

## `audio_denoise` — Noise Removal

Removes background noise from the sound: fans, air conditioning, traffic, hiss, room echo noise and electrical hum. 'voice' uses a small AI model trained on speech (strong: the voice stays, the noise between and under the words goes); 'standard' is a gentler spectral denoiser that keeps music and room sound. Put it over the whole video to clean every clip. Only the sound changes.

Timeline track: **audio**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `method` | enum | `voice` | voice, standard | voice = AI speech denoiser (RNNoise, a 0.3 MB model downloaded once): strong, for talking; standard = spectral denoiser (no model): gentler, keeps music and ambience. |
| `strength` | number | `0.85` | 0.0 … 1.0 | How much noise is removed. 1 = all it can; lower keeps a little of the room so the voice sounds natural. |
| `remove_rumble` | boolean | `True` |  | Cut very low rumble (wind, traffic, desk bumps) below 80 Hz. A voice has almost nothing there. |
| `remove_hum` | enum | `off` | off, 50, 60 | Remove electrical hum: 50 Hz (Europe, Asia, Africa, Pakistan, India) or 60 Hz (Americas), with its first harmonics. |
| `even_volume` | boolean | `False` |  | Even out the loudness to a standard level for online video (-16 LUFS, peaks below -1.5 dB), so quiet and loud parts sound alike. |

## `face_restoration` — AI Face Restoration

AI face restoration (GFPGAN): rebuilds sharp eyes, eyebrows, hair strands, beard and skin detail of small, soft or noisy faces, like phone 'enhance' apps. It RE-DRAWS detail, so the result is plausible rather than exact; 'identity' keeps your own colours and face shape and takes only the fine detail. Choose the face AI with 'model'. Slow without a graphics card; needs a 280-380 MB model (downloaded once).

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `model` | enum | `gfpgan` | gfpgan, gpen512, codeformer | Which face AI: gfpgan = natural and safe (default, Apache licence); gpen512 = the strongest redrawn detail, the most 'enhance app' look; codeformer = natural detail with the fidelity control. gpen512 and codeformer are for non-commercial use (each needs its own download). |
| `fidelity` | number | `0.6` | 0.0 … 1.0 | [codeformer] 0 = the AI's more redrawn face, 1 = stays closest to your own face. Low values can change the look of the eyes. |
| `strength` | number | `0.8` | 0.0 … 1.0 | How much of the restored face replaces the original (0 = off). |
| `identity` | number | `0.5` | 0.0 … 1.0 | Keep the original look: 0 = the AI's face as it is (can change skin tone and features slightly), 1 = only the AI's fine detail on top of your own colours and face shape. |
| `max_faces` | integer | `3` | 1 … 8 | Restore at most this many faces per frame (the largest ones). Each face costs processing time. |
| `min_face` | integer | `96` | 24 … 400 px | Faces narrower than this are skipped: on a small or blurry face the AI invents a different face. Lower it only if you want small faces restored anyway. |
| `detection_confidence` | number | `0.6` | 0.3 … 0.95 | Face detector threshold. Lower finds small or turned faces but may misfire. |

## `hair_colour` — Hair Colour

Changes the colour of a person's hair (black to brown, blonde, red, a fantasy colour...) and keeps its real strands, shine and shadows. An AI model finds the hair in every frame, the picture's edges refine it, and only the hair is recoloured: the face, skin, clothes and background are untouched. 'lighten' lets dark hair become light (or the other way) instead of only getting a tint. Only heads where a face is found are processed. Needs a 16 MB model (downloaded once).

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `color` | color | `#5a3825` |  | The new hair colour. |
| `strength` | number | `0.9` | 0.0 … 1.0 | How much of the new colour replaces the old (0 = off). |
| `lighten` | number | `0.6` | 0.0 … 1.0 | How far the hair's brightness moves to the new colour's brightness. 0 = keep the hair as bright as it is (only a tint), 1 = as bright as the new colour: use it when dark hair becomes blonde or red. |
| `intensity` | number | `1.0` | 0.0 … 1.5 | How vivid the new colour is. 1 = the colour as chosen, lower = paler and more natural (0 = no colour, only the new brightness), above 1 = more saturated. Unlike 'strength' it keeps the new lightness, so blonde stays light and red stays red, just softer. |
| `keep_shine` | number | `0.7` | 0.0 … 1.0 | Keep the shine white-ish (the highlights of real hair stay light instead of taking the colour). |
| `brightness` | number | `0.0` | -1.0 … 1.0 | Make the hair lighter (+) or darker (-) on top of the colour. |
| `only_grey` | boolean | `False` |  | Recolour only the grey / white strands (covers grey hair and leaves the rest as it is). |
| `thin_strands` | number | `0.0` | 0.0 … 1.0 | Catch the thin curls and loose strands the AI misses: pixels of the hair's own colour that are joined to the hair it found are coloured too (the screen and the skin are not). Raise it until the thin curl ends take the colour; too high can colour dark clothes touching the hair. |
| `edge` | number | `0.0` | -1.0 … 1.0 | Grow (+) or shrink (-) the area that counts as hair. Grow it if some hair keeps its old colour, shrink it if the skin or the background gets coloured. |
| `max_faces` | integer | `3` | 1 … 8 | Recolour the hair of at most this many people per frame (the largest faces). |
| `detection_confidence` | number | `0.6` | 0.3 … 0.95 | Face detector threshold (a head is found by its face). Lower finds small or turned faces but may misfire. |

## `skin_retouch` — Skin Retouch

Gently smooths the skin of each face (pores, small blemishes, uneven texture) while the eyes, eyebrows, lips, beard and hair stay sharp. Edge-preserving, and part of the real skin texture is kept so it never looks plastic. Never changes face shape.

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `amount` | number | `0.5` | 0.0 … 1.0 | How much the skin is smoothed (0 = off). |
| `texture` | number | `0.35` | 0.0 … 1.0 | How much of the natural skin texture is kept (more = more natural, less = smoother). |
| `size` | number | `0.5` | 0.0 … 1.0 | Size of what is smoothed: small = pores and fine texture only, large = also larger blemishes and blotches. |
| `feather` | number | `0.5` | 0.0 … 1.0 | Softness of the face region edge (relative to face size). |
| `detection_confidence` | number | `0.6` | 0.3 … 0.95 | Face detector threshold. Lower finds small/turned faces but may misfire. |

## `face_tone_correction` — Face & Skin Tone Correction

Detects and tracks faces (YuNet), balances face exposure automatically and adjusts skin colour only on the person's own skin tone. Never smooths skin or changes facial features.

◆ = can be keyframed (animated over time).

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `strength` ◆ | number | `1.0` | 0.0 … 1.0 | Overall amount of the correction. |
| `auto_exposure` | boolean | `True` |  | Bring the face toward target_brightness, smoothly over time. |
| `target_brightness` ◆ | number | `0.55` | 0.3 … 0.8 | Desired median skin brightness (0..1) for auto exposure. |
| `auto_strength` ◆ | number | `0.7` | 0.0 … 1.0 | How far auto exposure moves toward the target. |
| `max_auto_ev` ◆ | number | `1.0` | 0.0 … 2.0 EV | Largest automatic exposure change. |
| `exposure` ◆ | number | `0.0` | -2.0 … 2.0 EV | Manual face exposure (added to the automatic one). |
| `warmth` ◆ | number | `0.0` | -100.0 … 100.0 | Skin warmth: + warmer, - cooler. |
| `tint` ◆ | number | `0.0` | -100.0 … 100.0 | Skin tint: + magenta, - green. |
| `saturation` ◆ | number | `1.0` | 0.0 … 2.0 | Skin saturation (1 = unchanged). |
| `skin_only` | boolean | `True` |  | Colour changes only on skin (not beard, eyes, hair). |
| `feather` | number | `0.5` | 0.0 … 1.0 | Softness of the face region edge (relative to face size). |
| `detection_confidence` | number | `0.6` | 0.3 … 0.95 | Face detector threshold. Lower finds small/turned faces but may misfire. |

## `face_relighting` — Face Relighting

2D virtual lighting on tracked faces: key light from a chosen side, fill that lifts shadows, optional shadow deepening. Image-space approximation (no 3D face model), so it suits gentle corrections.

◆ = can be keyframed (animated over time).

Timeline track: **effects**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `key_angle` ◆ | number | `-45.0` | -90.0 … 90.0 deg | Key light side: -90 frame-left, 0 front, +90 frame-right. |
| `key_elevation` ◆ | number | `20.0` | 0.0 … 60.0 deg | Key light height (raises the bright side toward the forehead). |
| `light_master` | number | `1.0` | 0.0 … 1.5 x | MASTER LIGHT: scales the key light, the fill and the shadow depth together. 1 = as set, 0 = no relighting, above 1 = stronger (each still limited to its own maximum). |
| `key_intensity` ◆ | number | `0.5` | 0.0 … 1.0 | Key light strength (up to +1.5 EV on the lit side). |
| `fill` ◆ | number | `0.3` | 0.0 … 1.0 | Lifts dark areas of the face (up to +1 EV). |
| `shadow_depth` ◆ | number | `0.0` | 0.0 … 1.0 | Darkens the side away from the key for more contrast. |
| `feather` | number | `0.5` | 0.0 … 1.0 | Softness of the face region edge (relative to face size). |
| `detection_confidence` | number | `0.6` | 0.3 … 0.95 | Face detector threshold. Lower finds small/turned faces but may misfire. |

## `ai_upscale` — AI Resolution Enhancement

Real-ESRGAN super-resolution (x4 network, BSD-3) used instead of the normal scaler when the output is larger than the source. Runs on CPU or GPU (ONNX Runtime). It reconstructs plausible detail; it cannot recover detail that was never recorded, and on CPU it is slow (~0.5-3 s per frame).

◆ = can be keyframed (animated over time).

Timeline track: **video**

| parameter | type | default | range / values | description |
|---|---|---|---|---|
| `model` | enum | `general` | general, quality, quality_x2, anime | general: fast real-world model (CPU friendly). quality: Real-ESRGAN x4plus, finest detail, ~12x slower (GPU recommended). quality_x2: native 2x x2plus model, best for 1.5-2x jobs. anime: cartoons/anime/flat graphics. |
| `grain` ◆ | number | `0.0` | 0.0 … 1.0 | Re-add the source's own fine grain/noise so the result looks camera-made rather than painted. |
| `quality` | enum | `fast` | fast, best | fast: when the output is at most 2x the source, the network runs on a half-size frame (about 4x faster). best: always full size. |
| `denoise` | number | `0.5` | 0.0 … 1.0 | [general model] 0 keeps all texture (and noise); 1 removes noise strongly (smoother). |
| `strength` ◆ | number | `1.0` | 0.0 … 1.0 | Blend with a classical Lanczos upscale; lower looks more natural. |
| `temporal_stability` ◆ | number | `0.6` | 0.0 … 1.0 | Motion-compensated smoothing of the AI detail between frames (removes shimmer). 0 = per-frame. |
| `color_fidelity` | boolean | `True` |  | Keep the original's colour/exposure/contrast exactly; the AI only adds fine detail. |
| `face_detail` ◆ | number | `0.8` | 0.0 … 1.0 | Amount of AI detail on faces (1 = same as elsewhere). Lower avoids plastic skin and redrawn features. |

## `hair_edge_refinement` — Hair & Edge Refinement (matting)

Hair & Edge Refinement (matting)

> **Not available in this build.** Not a separate operation: use background_removal with mode 'screen' (green/blue screen) or 'ai' (no screen). Both produce hair-level partial transparency, solve the subject colour out of edge pixels and clean the matte; edge_shrink, edge_soften and temporal_smooth fine-tune it.


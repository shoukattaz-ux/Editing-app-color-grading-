"""Ready-made looks: tested blueprints a user can add with one click (no JSON needed).

Every template is an ordinary blueprint (the same format an AI would write), so it is validated by the same registry-driven checks and can be
edited afterwards like any other effects. They never contain files: a background is chosen by the user in the Backgrounds panel.
`scale` > 1 means "also export at that many times the source size" (used by the AI upscale looks)."""
from __future__ import annotations
from typing import Any

SECTIONS = ("Enhance", "Start to finish", "Green screen", "Face", "Hair", "Colour", "Quality")


def _op(i: str, t: str, **p: Any) -> dict:
    return {"id": i, "type": t, "parameters": p}                  # no start/end = the whole video


_KEY = _op("key", "background_removal", mode="screen", hair_detail=0.7, edge_soften=0.1)        # professional green-screen key; the AI restores fine hair strands at the edge
_BG = _op("bg", "background_replacement", color="#0b0b2e", fit="cover", subject_anchor="bottom", contact_shadow=0.3, reflection=0.15)
_FACE = [_op("fr", "face_restoration", strength=0.5), _op("skin", "skin_retouch", amount=0.4), _op("tone", "face_tone_correction"),
         _op("light", "face_relighting", key_intensity=0.4)]
_KEY_SALON = _op("key", "background_removal", mode="screen", edge_shrink=0.0, hair_detail=1.0, strand_boost=1.0, similarity=0.08, edge_color_fix=True)       # keeps thin curls and loose strands: no edge shrink
_BG_SALON = _op("bg", "background_replacement", color="#2a2036", fit="cover", shadow=0.3, shadow_blur=30, floor_y=0.79, reflection=0.2)  # a soft wall shadow + a faint floor reflection (floor line at 79% of the height)
_CINE = _op("grade", "color_grading", cinematic=0.6, cinematic_style="teal_orange", saturation=1.1, contrast=1.05)
_STUDIO = _op("look", "studio_look")


def _t(id: str, section: str, title: str, text: str, ops: list[dict], needs: str = "", scale: int = 1, **extra: Any) -> dict:
    """extra: split = the look is a split screen: the editor asks for the extra clip and sets this split (top share, divider) with it; output = export settings the look sets too (e.g. a transparent codec); uses_source = the look needs the photo itself as an asset (the editor imports it); strength_ops = the ops whose Amount the card's Strength slider sets"""
    assets = [{"id": "orig", "type": "image", "path": "@photo"}] if extra.get("uses_source") else []
    bpd = {"blueprint_version": "1.0", "project": {"name": title}, "assets": assets, "operations": ops}
    if extra.get("output"): bpd["output"] = dict(extra["output"])           # a look that also sets how the video is exported (the editor applies it with the look)
    return {"id": id, "section": section, "title": title, "description": text, "needs": needs, "scale": scale,
            "split": extra.get("split"), "uses_source": bool(extra.get("uses_source")), "strength_ops": list(extra.get("strength_ops", [])),
            "blueprint": bpd}


def _dep(o: dict, *ids: str) -> dict:
    return {**o, "depends_on": list(ids)}


TEMPLATES: list[dict] = [
    _t("fix_overexposed", "Enhance", "Fix an overexposed or hazy photo",
       "For a washed-out, hazy or too bright photo of a person (sun glare, a blown-out wall). The person and the background are corrected separately: "
       "the person gets deeper shadows and contrast (darker, denser hair and clothes) and a face tone fix, and the background gets haze removed and the highlights brought down. "
       "Use the Strength slider to make it milder or stronger. Photos only. Needs the AI person model (15 MB, downloaded once).",
       [_op("key", "background_removal", mode="ai"),
        _dep(_op("bg", "background_replacement", asset_id="orig", fit="cover"), "key"),
        _op("face", "face_tone_correction", strength=0.6, target_brightness=0.55),
        _dep(_op("wall", "color_grading", apply_to="background", dehaze=0.7, highlights=-0.6, whites=-0.4, contrast=1.12, saturation=1.12, exposure=-0.25), "bg"),
        _dep(_op("me", "color_grading", apply_to="subject", curve_master=[[0, 0], [0.3, 0.1], [0.55, 0.5], [1, 1]], saturation=1.12, contrast=1.08), "bg")],
       "A photo of a person", uses_source=True, strength_ops=["wall", "me"]),
    _t("enhance_photo", "Enhance", "Enhance photo (the 'enhance app' look)",
       "One click for a soft, old or low-quality photo or video of a person: 2x AI upscale, the strongest face detail (GPEN: eyes, eyebrows, skin texture, hair), a little skin smoothing and an automatic exposure and colour fix. "
       "Slow without a graphics card. The face AI is for non-commercial use.",
       [_op("up", "ai_upscale", model="general", quality="fast", face_detail=1.0, denoise=0.7),
        _op("faces", "face_restoration", model="gpen512", strength=1.0, identity=0.35, min_face=48, max_faces=6),
        _op("skin", "skin_retouch", amount=0.3),
        _op("fix", "color_grading", auto_enhance=0.5, enhance_style="natural")], "A photo or video with a visible face", 2),
    _t("enhance_natural", "Enhance", "Enhance photo, natural (safe for any use)",
       "The same as above with the natural GFPGAN face AI (free for commercial use): less dramatic, keeps the face closer to the original.",
       [_op("up", "ai_upscale", model="general", quality="fast", face_detail=0.8),
        _op("faces", "face_restoration", model="gfpgan", strength=0.8, identity=0.5, min_face=64, max_faces=4),
        _op("skin", "skin_retouch", amount=0.25),
        _op("fix", "color_grading", auto_enhance=0.4, enhance_style="natural")], "A photo or video with a visible face", 2),
    _t("club_night_full", "Start to finish", "Club night: green screen to finished video",
       "The complete look: removes the green (fine hair strands included), puts the person in a club scene, restores and retouches the face, "
       "adds a cinematic grade and a finishing look. Then pick your own club picture or video in Backgrounds.",
       [_KEY, _BG, _op("clean", "video_enhancement", denoise=0.3, sharpen=0.2), *_FACE, _CINE, _STUDIO], "A green-screen video"),
    _t("split_screen_top_clip", "Start to finish", "Split screen: a clip on top, you below (green screen)",
       "The look of a vertical Short: another clip or picture (for example a space or news video) fills the TOP half and you, with the green screen removed (fine hair kept), your own background, a soft shadow, "
       "face restoration and a studio finish, fill the bottom half, with a thin blue divider line. Click Add to project, then choose the top clip. Set 1080x1920 as the output (done for you). "
       "Pick your background in Backgrounds. If you stand small in the bottom part, cut your video to the shape of that part with Crop (Output panel). The sound is yours. "
       "Change the split (size of the parts, which part of the clip shows, divider, clip at the bottom) in the Output panel > Split screen.",
       [_KEY_SALON, _op("bg", "background_replacement", color="#2a2036", fit="cover", shadow=0.25, shadow_blur=30, contact_shadow=0.3, subject_anchor="bottom"),
        _op("fr", "face_restoration", strength=0.5, max_faces=1), _dep(_op("look", "studio_look", amount=0.55, depth=0.2), "bg")],
       "A green-screen video", output={"resolution": "1080x1920"}, split={"top": 0.5, "line_color": "#1e90ff", "line_width": 6}),
    _t("salon_full", "Start to finish", "Salon video: green screen to a finished salon look",
       "The fine-hair key, a background with shadow and floor reflection, AI face restoration (only the biggest face, so a second person is left alone) and a gentle studio finish that blends the person into the salon's light. "
       "Pick your salon picture in Backgrounds. Add a hair colour from the Hair section if you want one (set it to colour only the biggest head). Add '2x AI upscale' from Quality for more size: slow without a strong graphics card.",
       [_KEY_SALON, _BG_SALON, _op("fr", "face_restoration", strength=0.5, max_faces=1), _dep(_op("look", "studio_look", amount=0.55, depth=0.2), "bg")], "A green-screen video"),
    _t("club_night_hd", "Start to finish", "Club night + 2x AI upscale (best quality, slow)",
       "The complete club look and the picture is also rebuilt at twice the size (for example 720p becomes 1440p). "
       "Slow on a computer without a strong graphics card.",
       [_KEY, _BG, _op("clean", "video_enhancement", denoise=0.3, sharpen=0.2), *_FACE, _CINE, _STUDIO,
        _op("up", "ai_upscale", model="general", quality="fast")], "A green-screen video", 2),
    _t("salon_green_screen", "Green screen", "Salon: fine-hair key, shadow and floor reflection",
       "The green-screen cut-out tuned for curly and loose hair (nothing is shrunk, Hair detail 100% restores strands at the edge and Strand boost 100% keeps thin faint strands and curl ends visible), on a background with a soft cast shadow on the wall "
       "and a faint reflection on the floor (the floor line is at 79% of the picture height: move it in the background's settings for another picture). Pick your own salon picture in Backgrounds. "
       "Very blurry strand tips stay faint: the footage itself has little there.",
       [_KEY_SALON, _BG_SALON], "A green-screen video or photo"),
    _t("transparent_prores", "Green screen", "Transparent cut-out: ProRes 4444 (for Premiere, Resolve, Final Cut, After Effects)",
       "Removes the green screen (fine hair kept) and puts NOTHING behind the person. It also sets the export to ProRes 4444 in a .mov file, which keeps real transparency: put the clip above a new background in your other video editor. "
       "Big files. Do not add a background here: a background and transparency cannot be exported together (the app tells you). Shadows, reflections and the studio light blend need a background, so add those in the other editor.",
       [_KEY_SALON], "A green-screen video or photo", output={"format": "mov", "codec": "prores4444"}),
    _t("transparent_webm", "Green screen", "Transparent cut-out: WebM (small file, for CapCut, OBS, Resolve, browsers)",
       "The same transparent cut-out as a small WebM (VP9 with alpha) file: plays with transparency in Chrome, Edge and Firefox and imports into OBS, CapCut and Resolve. Check the edges of thin hair in your editor. "
       "No background is added: a background and transparency cannot be exported together.",
       [_KEY_SALON], "A green-screen video or photo", output={"format": "webm", "codec": "vp9_alpha", "crf": 20}),
    _t("transparent_ai", "Green screen", "Transparent cut-out of a person without a green screen (ProRes 4444)",
       "For a person filmed in front of an ordinary background: the AI finds the person and removes everything else; the export is set to ProRes 4444 (.mov) so the area stays transparent. "
       "Needs the AI person model (15 MB, downloaded once). Less exact than a green screen on fast movement and fine hair.",
       [_op("key", "background_removal", mode="ai")], "A video or photo of a person", output={"format": "mov", "codec": "prores4444"}),
    _t("clean_green_cutout", "Green screen", "Remove green screen (keeps fine hair)",
       "The professional green or blue screen key: finds the screen colour by itself, copes with uneven lighting, and the AI brings back fine hair strands at the edge (Hair detail 70%). "
       "Add any background afterwards. Raise or lower Hair detail in Properties: more catches finer strands, less trusts the key alone.", [_KEY], "A green-screen video or photo"),
    _t("remove_bg_ai", "Green screen", "Remove the background without a green screen (AI)",
       "For a person filmed in front of any ordinary background: the AI finds the person and removes everything else, with soft hair edges. Needs the AI person model (15 MB, downloaded once). "
       "Less exact than a green screen on fast movement.", [_op("key", "background_removal", mode="ai")], "A video or photo of a person"),
    _t("on_dark_floor", "Green screen", "On a dark stage floor",
       "Cut-out on a dark colour with a soft shadow and a faint reflection under the feet, like a stage floor.",
       [_KEY, _op("bg", "background_replacement", color="#10102a", fit="cover", subject_anchor="bottom", contact_shadow=0.5, reflection=0.25, shadow=0.2)],
       "A green-screen video"),
    _t("club_light_boxes", "Green screen", "Club lights: three coloured boxes",
       "Red from the left, blue from the right and gold from above, each in its own box on the subject. Drag the boxes on the preview to place them. Needs a background.",
       [_KEY, _BG, _op("look", "studio_look", preset="none", ambient_match=0.5, colour_light=0.9, colour_light_side_a="off", colour_light_side_b="off", colour_zones=[
           {"x0": 0.15, "y0": 0.1, "x1": 0.5, "y1": 0.95, "color": "#ff2a55", "side": "left", "reach": 0.7, "intensity": 1.0, "soft": 0.3},
           {"x0": 0.5, "y0": 0.1, "x1": 0.85, "y1": 0.95, "color": "#19b8ff", "side": "right", "reach": 0.7, "intensity": 1.0, "soft": 0.3},
           {"x0": 0.3, "y0": 0.0, "x1": 0.7, "y1": 0.5, "color": "#ffc21a", "side": "top", "reach": 0.6, "intensity": 0.8, "soft": 0.4}])],
       "A green-screen video"),
    _t("all_faces", "Face", "Every face: restore, tone, retouch and relight",
       "One look for every face in the picture (up to 8, including people in the background): restores detail (natural GFPGAN face AI, free for commercial use), evens the face brightness and colour, "
       "smooths the skin while keeping its texture, and adds a soft key light. Slow without a graphics card.",
       [_op("faces", "face_restoration", model="gfpgan", strength=0.6, identity=0.6, min_face=48, max_faces=8),
        _op("tone", "face_tone_correction", strength=0.7), _op("skin", "skin_retouch", amount=0.3), _op("light", "face_relighting", key_intensity=0.3, fill=0.2)],
       "A video or photo with faces"),
    _t("all_faces_strong", "Face", "Every face, strongest detail (GPEN)",
       "The same four steps with the strongest face AI (GPEN): the most 'enhance app' look, redrawing eyes, brows and skin pores. For non-commercial use. Check the faces: it can change small features.",
       [_op("faces", "face_restoration", model="gpen512", strength=0.9, identity=0.4, min_face=48, max_faces=8),
        _op("tone", "face_tone_correction", strength=0.7), _op("skin", "skin_retouch", amount=0.3), _op("light", "face_relighting", key_intensity=0.3, fill=0.2)],
       "A video or photo with faces"),
    _t("hair_black", "Hair", "Hair: black and glossy",
       "Deep black hair that keeps its shine and strands. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#14100e", lighten=0.9, keep_shine=0.9, brightness=-0.05, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_dark_brown", "Hair", "Hair: dark brown",
       "A natural dark brown. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#3b2417", lighten=0.6, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_chestnut", "Hair", "Hair: chestnut brown",
       "A warm medium brown with a little red. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#6b3b1e", lighten=0.6, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_auburn_red", "Hair", "Hair: auburn red",
       "A deep natural red-brown. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#7a2d17", lighten=0.7, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_red", "Hair", "Hair: bright red",
       "A strong, saturated red. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#a8321f", lighten=0.7, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_ginger", "Hair", "Hair: ginger",
       "A warm copper-orange. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#c8672a", lighten=0.8, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_blonde", "Hair", "Hair: blonde",
       "Dark hair becomes a natural light blonde (it is lightened, not only tinted). Check the roots and the edges. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#e0bd7a", lighten=1.0, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_platinum", "Hair", "Hair: platinum",
       "Very light, almost white blonde. Dark hair has to be lightened a lot, so check the strands and the edges. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#e8e0cc", lighten=1.0, keep_shine=0.7, brightness=0.1, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_pink", "Hair", "Hair: pink",
       "A fashion pink. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#e66aa0", lighten=1.0, keep_shine=0.6, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_blue", "Hair", "Hair: electric blue",
       "A fantasy blue that keeps the real strands and shine. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#2b5bff", lighten=0.7, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_purple", "Hair", "Hair: purple",
       "A fantasy purple. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once. Open the effect to fine-tune: colour, how much it is lightened, the shine, and the hair edge.",
       [_op("hair", "hair_colour", color="#7a3bd1", lighten=0.7, keep_shine=0.7, brightness=0.0, strength=0.9)],
       "A video or photo with a visible face"),
    _t("hair_cover_grey", "Hair", "Hair: cover the grey",
       "Recolours only the grey and white strands to a natural dark brown and leaves the rest of the hair as it is. Changes only the hair of every person with a visible face (up to 3); the AI hair model is 16 MB, downloaded once.",
       [_op("hair", "hair_colour", color="#3b2a20", lighten=1.0, keep_shine=0.7, only_grey=True, strength=0.9)],
       "A video or photo with a visible face"),
    _t("clean_sound", "Quality", "Clean the sound (remove noise)",
       "Removes background noise from talking over the whole video: fans, air conditioning, traffic, hiss and low rumble. Uses a small AI voice cleaner (0.3 MB, downloaded once). You hear it after Apply to full video or in the export.",
       [_op("noise", "audio_denoise", method="voice", strength=0.85, remove_rumble=True)],
       "A video with talking"),
    _t("clean_sound_level", "Quality", "Clean the sound and even the volume",
       "The same noise removal, plus electrical hum removal (50 Hz) and an even, standard loudness for online video (-16 LUFS), so quiet and loud parts sound alike.",
       [_op("noise", "audio_denoise", method="voice", strength=0.85, remove_rumble=True, remove_hum="50", even_volume=True)],
       "A video with talking"),
    _t("natural_portrait", "Face", "Natural portrait",
       "Restores detail, smooths skin without making it plastic, evens the face brightness and adds a soft key light.", _FACE, "A visible face"),
    _t("skin_glow", "Face", "Soft skin glow",
       "Stronger skin smoothing (texture is kept) with warm, even face colour.",
       [_op("skin", "skin_retouch", amount=0.65, texture=0.4), _op("tone", "face_tone_correction", warmth=0.1)], "A visible face"),
    _t("cinematic_teal_orange", "Colour", "Cinematic teal and orange", "The classic film look: warm skin against teal shadows.",
       [_op("grade", "color_grading", cinematic=0.7, cinematic_style="teal_orange", contrast=1.05)]),
    _t("moody_night", "Colour", "Moody night", "Darker, cooler and more contrasty: good for clubs and night scenes.",
       [_op("grade", "color_grading", cinematic=0.7, cinematic_style="moody", saturation=1.05)]),
    _t("golden_hour", "Colour", "Golden hour", "Warm, glowing sunset colours.",
       [_op("grade", "color_grading", cinematic=0.6, cinematic_style="golden")]),
    _t("punchy_clean", "Colour", "Clean and punchy", "Automatic correction of exposure and colour with a crisp finish. Good first step for any footage.",
       [_op("grade", "color_grading", auto_enhance=0.6, enhance_style="crisp")]),
    _t("clean_sharp", "Quality", "Clean and sharp", "Reduces camera noise and adds light sharpening.",
       [_op("clean", "video_enhancement", denoise=0.3, sharpen=0.25)]),
    _t("upscale_2x", "Quality", "2x AI upscale", "Rebuilds the picture at twice the size with AI. Slow without a strong graphics card.",
       [_op("up", "ai_upscale", model="general", quality="fast")], "", 2),
]

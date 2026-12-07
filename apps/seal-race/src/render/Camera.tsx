/**
 * High chase camera (C3b framing): behind and above the player's seal,
 * looking down the track so the racers ahead are visible.
 *
 * The camera rides the track spline a few metres BEHIND the seal instead of
 * a fixed offset in the seal's frame: in the hairpin a straight-back offset
 * would swing outside the snowbanks, and in the tunnel it would poke through
 * the roof. Following the centre line keeps it inside by construction.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { PerspectiveCamera, Vector3 } from 'three';
import { frameAt, mainSOf, makeFrame, routeOfS, sectionKindAt } from './trackPath';
import { useUi } from '../store';
import { frameShared } from './shared';
import { PLAYER_SEAT } from '../game/loop';
import { RULES, TICK_HZ } from '../game/sim';
import type { RaceRunner } from '../game/loop';
import { applyCameraShake, undoCameraShake } from './fx/shake';
import { lookZone } from './look/Lighting';
import { spiralCentre } from './CanyonEnv';
import type { TrackPath } from './trackPath';
import { ROUTE_BASE, halfWidthAt } from './trackPath';
import { lineup, lineupFocus } from './FinishLineup';
import { CAMERA_DISTANCE, useCameraPrefs } from './cameraPrefs';
import { useLoading } from '../lobby/loading';
import { spectating } from '../game/spectate';
import { CINE, finishCam, flyoverPose, smooth01 } from './cameraShots';

// belly-slide framing: low and close, the seal fills a clear part of the lower-middle
// screen and the track still reads ahead. The follow below has no speed lag, so
// these are the real distances (the old world-space spring trailed ~1.5 m at speed).
const BACK = 3.9;
const HEIGHT = 1.6;
const TUNNEL_HEIGHT = 1.5;
const DIVE_HEIGHT = 1.15;
/** Distance behind the seal inside the dive tube (m). */
const DIVE_BACK = 2.2; // 3 m back lagged above the steep tube and lost the seal
/** the zigzag spiral framing: share of the aim pulled toward the helix centre, how far below the seal it aims, and
 *  the camera's outward (negative: in over the pit edge) / upward shift (metres). */
const SPIRAL_AIM = 0.25;
const SPIRAL_DIP = 0.3; // 1.0 pulled the aim down and sat the seal behind the bottom HUD
const SPIRAL_OUT = 1.0;
const SPIRAL_UP = 0.2;
// far enough and high enough that the view stays near level on the steep drops
const LOOK_AHEAD = 10;
/** Downward pitch of the view, measured in the SEAL's frame (so slopes don't tip it): the camera
 * looks down at the seal as in C3b, with the horizon near the top of the screen. */
const PITCH = 0.25;
const PITCH_TIGHT = 0.2;
const PITCH_BOOST = 0.07;
const BASE_FOV = 46;
/** Extra framing while the player boosts (C4b): a little back and up, tipped toward the trail. */
const BOOST_BACK = 0.8;
const BOOST_UP = 0.6;
/** Spectating another racer: a broadcast framing, a little further back and higher than your own chase view. */
const SPECTATE_BACK = 1.08;
const SPECTATE_UP = 1.1;
/** Roll into bends (radians per m/s² of the seal's sideways acceleration), and its cap (about 2 degrees). */
const ROLL_PER_ACC = 0.0022;
const ROLL_MAX = 0.035;
/** Speed in the field of view: degrees per m/s over SPEED_FOV_FROM, up to SPEED_FOV_MAX. */
const SPEED_FOV_FROM = 12;
const SPEED_FOV_PER = 0.45;
const SPEED_FOV_MAX = 3.5;
/** Mega ramp air: the camera swings this far toward the road's middle and up (m), so the flight reads from a three-quarter view. */
const AIR_SWING = 1.5;
const AIR_UP = 0.5;
/** The flyover runs only for a race met at the start of its countdown (not a remount mid-countdown). */
const COUNTDOWN_START_MAX = 30;
/** Countdown framing: height of the aim over the seal's frame, 10 m ahead (m). */
const PRE_AIM = 0.4;

/** s moved by d along the seal's route; off either end of a branch it continues on the main track. */
function routeShift(path: TrackPath, s: number, d: number): number {
  const k = routeOfS(s);
  const b = k ? path.branches[k - 1] : undefined;
  if (!b) return s + d;
  const l = s - k * ROUTE_BASE + d;
  if (l < 0) return b.fromS + l;
  if (l > b.length) return b.toS + (l - b.length);
  return s + d;
}


/** Curvature at sample ci, averaged over ±2 m (triangle weights) to take out the spline's sample-to-sample noise. */
function curvAround(path: TrackPath, ci: number): number {
  let sum = 0, wsum = 0;
  for (let k = -CURV_SPAN; k <= CURV_SPAN; k++) {
    const w = CURV_SPAN + 1 - Math.abs(k);
    sum += (path.curv[Math.min(path.n - 1, Math.max(0, ci + k))] ?? 0) * w;
    wsum += w;
  }
  return sum / wsum;
}
const CURV_SPAN = 4; // samples (0.5 m each)
/** Time smoothing of the signed curvature (1/s): about a quarter second. */
const CURV_SMOOTH = 4;

export function ChaseCamera({ runner }: { runner: RaceRunner }) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const tmp = useMemo(() => ({
    f: makeFrame(), fp: makeFrame(), desired: new Vector3(), look: new Vector3(), ndc: new Vector3(), guard: 0, curLook: new Vector3(), init: false, vista: 0, hop: 0, pit: 0, bend: 0, spiral: undefined as ReturnType<typeof spiralCentre> | undefined, diveB: null as TrackPath['branches'][number] | null, height: HEIGHT, anchor: new Vector3(), off: new Vector3(), lookOff: new Vector3(), fa: makeFrame(), framing: 0, post: 0, boost: 0, c: new Vector3(), rd: new Vector3(), rl: new Vector3(), fr: makeFrame(),
    // presentation extras: roll into bends, the tunnel-entry kick, mega-air swing, and the cinematic shots
    pre: 0, kSm: 0, roll: 0, kick: 0, wasTunnel: false, air: 0, flyOn: null as boolean | null, skip: false, fly: 0, cine: 0,
    cinePos: new Vector3(), cineLook: new Vector3(), fq: makeFrame(),
    finTick: -1, finT: 0, finMode: 0, finSide: 1, rival: -1, finW: 0, finLook: new Vector3(), finLookInit: false,
  }), []);

  // the start flyover is skippable: any key or click during it cuts to the chase view
  useEffect(() => {
    // only once the race is on screen (a key pressed behind the loading screen does not count)
    const skip = (): void => { if (useLoading.getState().phase === 'off' || useLoading.getState().phase === 'out') tmp.skip = true; };
    window.addEventListener('keydown', skip);
    window.addEventListener('pointerdown', skip);
    return () => { window.removeEventListener('keydown', skip); window.removeEventListener('pointerdown', skip); };
  }, [tmp]);

  // debug: where a point `y` m above the road at distance `sAbs` (route-virtual) lands on screen, NDC [x, y]
  // (frame checks for set pieces above the road, e.g. a leap over the track)
  useEffect(() => {
    const f = makeFrame();
    const p = new Vector3();
    (window as unknown as Record<string, unknown>).__sealCamProbe = (sAbs: number, y: number, lat = 0): number[] | null => {
      const path = frameShared.path;
      if (!path) return null;
      frameAt(path, sAbs, f);
      p.copy(f.p).addScaledVector(f.r, lat).addScaledVector(f.u, y).project(camera);
      return [+p.x.toFixed(3), +p.y.toFixed(3), +camera.fov.toFixed(1)];
    };
  }, [camera]);

  useFrame((state, dtRaw) => {
    const path = frameShared.path;
    if (!path) return;
    // LOOK: last frame's shake offset comes off before the follow runs (see fx/shake.ts)
    undoCameraShake(camera);
    const dt = Math.min(dtRaw, 0.1);
    const prefs = useCameraPrefs.getState();
    const dist = CAMERA_DISTANCE[prefs.distance];
    const motion = prefs.motion === 'full';
    const view = !Number.isNaN(frameShared.viewS);
    // spectating after your finish follows a racer, so it keeps the spiral / bend framing and the frame guard
    // (the debug __sealView park does not)
    const follow = !view || spectating();
    const s = view ? frameShared.viewS : frameShared.s[PLAYER_SEAT]!;
    const lat = view ? frameShared.viewLat : frameShared.lat[PLAYER_SEAT]!;
    // tight turns (the hairpin): pull the look point in and lift the camera, so
    // the seal stays centred instead of the view swinging across the bend
    // on a branch (route-virtual s) the curvature of the main track nearby is a fine stand-in
    const onBranch = routeOfS(s) > 0;
    const ci = Math.round((mainSOf(path, s) - path.s0) / path.step);
    // the spline's curvature is noisy sample to sample (a hairpin exit reads ±0.004 around zero, then 0.013, 0.027...):
    // average it over ±2 m of road, and keep a time-smoothed signed copy for everything that picks a side
    const curvS = curvAround(path, ci);
    tmp.kSm += (curvS - tmp.kSm) * (1 - Math.exp(-CURV_SMOOTH * dt));
    const curv = Math.abs(curvS);
    const tight = onBranch ? 0 : Math.min(1, curv * 12);
    const me = runner.state.seals[PLAYER_SEAT]!;
    // boost framing level (smoothed): eases back and up a touch so the DAG trail behind the tail shows
    const boostNow = !view && me.boostTicksLeft > 0 ? 1 : 0;
    tmp.framing += (boostNow - tmp.framing) * (1 - Math.exp(-4 * dt));
    // scenic stretches (lookZone 'bonus' on Glacier, 'cathedral' on Ice Canyon): eased weight for a wider, higher view
    tmp.vista += ((lookZone.name === 'bonus' || lookZone.name === 'cathedral' ? lookZone.weight : 0) - tmp.vista) * (1 - Math.exp(-2 * dt));
    // start screen / countdown: a touch higher to show the pods and the arch
    // eased out over about a second after GO: the camera comes down from the countdown height as the field
    // spreads, instead of dropping straight in among the pods (it framed pod rims and a cloud of bumps at GO)
    const preNow = runner.state.phase === 'countdown' && !view ? 1 : 0;
    tmp.pre = preNow >= tmp.pre ? preNow : tmp.pre + (preNow - tmp.pre) * (1 - Math.exp(-1.8 * dt));
    const pre = tmp.pre < 0.005 ? 0 : tmp.pre;
    // no zigzag vista swing: on the 90 s helix (every lobe at full tightness) turning toward the pillar lost the
    // seal for seconds; the gentle look-into-turn and the frame guard below keep the seal lower-middle
    const backD = BACK * (1 - tight * 0.05) * dist.back * (view ? SPECTATE_BACK : 1) + BOOST_BACK * tmp.framing;
    // on a branch, a point behind the start (or ahead of the end) of the branch lies on the MAIN track
    // (frameAt would clamp it to the branch's first frame): the camera follows the seal down the dive hole
    // from the road behind it instead of sticking at the hole
    const camS = routeShift(path, s, -backD);
    const inTunnel = sectionKindAt(path, camS) === 'tunnel' || sectionKindAt(path, s + 4) === 'tunnel';
    // Ice Canyon dive tunnel: low inside the tube; it drops fast as the seal goes under
    const diving = sectionKindAt(path, s + 1) === 'dive';
    const kh = 1 - Math.exp(-(diving ? 8 : 3) * dt);
    // the distance setting scales the open-air height; in the tunnel only Near lowers it (the roof stays clear)
    tmp.height += ((diving ? DIVE_HEIGHT : inTunnel ? TUNNEL_HEIGHT * Math.min(1, dist.up) : HEIGHT * dist.up * (view ? SPECTATE_UP : 1)) - tmp.height) * kh;
    // entering the ice tunnel: a short widening of the view (eased by the fov follow), a whoosh, not a cut
    if (inTunnel && !tmp.wasTunnel && !view && motion && runner.state.phase === 'racing') tmp.kick = 1;
    tmp.wasTunnel = inTunnel;
    tmp.kick *= Math.exp(-2.2 * dt);
    // results: pull up and back so the finish area frames calmly behind the panel
    const post = useUi.getState().screen === 'results' ? 1 : 0;
    tmp.post += (post - tmp.post) * (1 - Math.exp(-5 * dt));
    // countdown: high and back, looking down on the pods and the arch (the start framing);
    // tight turns: lift so the whole bend and the pillar read
    // in the dive tube nothing lifts the camera (a boost lift put it above the tube, looking down through it)
    const h = diving ? tmp.height : tmp.height + pre * 4.5 + tight * 1.1 * (1 - 0.8 * tmp.pit) + BOOST_UP * tmp.framing * (inTunnel ? 0.3 : 1);

    frameAt(path, camS - pre * 7, tmp.f);
    // the camera's own lateral stays on the road: a seal riding up the curb (the hairpin, no steering) must
    // not drag the camera out over the bank, where it ended up staring down at the snow
    const hw = halfWidthAt(mainSOf(path, s)) - 0.6;
    const latCam = Math.max(-hw, Math.min(hw, lat)) * (1 - 0.1 * tight);
    // a ramp ride and its air arc: the camera rises with most of it, so the seal stays in frame and the view
    // clears the kicker (it stared into the ramp's back while the seal flew out of the top of the frame)
    tmp.hop += ((view ? 0 : frameShared.hop[PLAYER_SEAT]! * 0.9) - tmp.hop) * (1 - Math.exp(-10 * dt));
    const hopAnchor = tmp.hop;
    tmp.desired.copy(tmp.f.p).addScaledVector(tmp.f.r, latCam).addScaledVector(tmp.f.u, h + tmp.hop);
    // a mega ramp flight: the camera swings a little toward the road's middle and up, a three-quarter view of the
    // tricks; still behind the seal with the landing ahead in view (no cut, the player keeps the whole road)
    const megaAir = !view && motion && me.airTicks > 0 && !me.hopAir && me.airMax >= RULES.MEGA_AIR_TICKS;
    tmp.air += ((megaAir ? 1 : 0) - tmp.air) * (1 - Math.exp(-(megaAir ? 3 : 2) * dt));
    if (tmp.air > 0.001) tmp.desired.addScaledVector(tmp.f.r, (lat >= 0 ? -1 : 1) * AIR_SWING * tmp.air).addScaledVector(tmp.f.u, AIR_UP * tmp.air);
    const la = LOOK_AHEAD * (1 - tight * 0.65);
    frameAt(path, routeShift(path, s, la), tmp.fp);
    tmp.look.copy(tmp.fp.p).addScaledVector(tmp.fp.r, (onBranch ? lat : latCam * 0.7 + (lat - latCam * 0.7) * tight));
    frameAt(path, s, tmp.fa);
    tmp.anchor.copy(tmp.fa.p).addScaledVector(tmp.fa.r, lat).addScaledVector(tmp.fa.u, hopAnchor);
    if (diving) tmp.look.addScaledVector(tmp.fp.u, 1.0);
    else {
      // height of the look point measured in the seal's own frame (slope-independent pitch);
      // the countdown keeps its old, higher aim at the pods and the arch
      // the two scenic stretches (Glacier bonus vista, the Ice Canyon cathedral) lift the view toward the sky / roof
      const pitch = PITCH + (PITCH_TIGHT - PITCH) * tight + PITCH_BOOST * tmp.framing - 0.26 * tmp.vista;
      // countdown: aimed low enough that the pods sit in the lower third, not on the bottom edge behind the HUD
      const lh = (h - Math.tan(pitch) * (backD + la)) * (1 - pre) + PRE_AIM * pre;
      tmp.c.copy(tmp.look).sub(tmp.anchor);
      tmp.look.addScaledVector(tmp.fa.u, lh - tmp.c.dot(tmp.fa.u));
    }
    // tight bends: look a little into the turn, so the inside (the zigzag's pillar and pit, the waterfall's falls across the pool) is in view
    const turnSign = Math.sign(curvS);
    // on a constant-radius turn the camera and the look-ahead point both sit on the arc, so the seal falls
    // off the line between them toward the inside: aim nearer the seal as the turn tightens (seal centred)
    if (tight > 0.01 && !diving) {
      const up = tmp.c.copy(tmp.look).sub(tmp.anchor).dot(tmp.fa.u);
      tmp.rl.copy(tmp.anchor).addScaledVector(tmp.fa.t, 6).addScaledVector(tmp.fa.u, up);
      tmp.look.lerp(tmp.rl, tight * 0.65);
    }
    // only when the seal is not out on the turn's outside edge (there it pushed the seal off the frame's side)
    const inside = Math.max(0, Math.min(1, 0.5 + (0.5 * turnSign * lat) / Math.max(1, hw)));
    tmp.look.addScaledVector(tmp.fp.r, turnSign * tight * 1.2 * inside);

    // results (the trophy shot): stand in front of the top three finishers, looking back at them
    // finish lineup (FinishLineup.tsx): frame the pads' centre; the wider the lineup, the further back, higher and
    // more from the screen-right side the camera stands, so the front row and most of the back row read left of the
    // results panel (a full field of 10: the far end of the back row may sit behind the panel)
    const lw = tmp.post > 0.01 && lineup.owner === runner ? lineupFocus(tmp.c, tmp.fr) : 0;
    if (lw > 0) {
      const w = Math.min(1, Math.max(0, (lw - 3.2) / 5.3));
      tmp.rd.copy(tmp.c).addScaledVector(tmp.fr.t, 6 + 7 * w).addScaledVector(tmp.fr.u, 1.5 + 2.9 * w).addScaledVector(tmp.fr.r, -4 * w);
      // a slow drift so the lineup breathes behind the results panel (a fraction of a metre)
      if (motion) tmp.rd.addScaledVector(tmp.fr.r, Math.sin(state.clock.elapsedTime * 0.21) * 0.45).addScaledVector(tmp.fr.u, Math.sin(state.clock.elapsedTime * 0.13) * 0.12);
      tmp.rl.copy(tmp.c).addScaledVector(tmp.fr.u, 0.9 - 0.4 * w).addScaledVector(tmp.fr.r, -(3.4 + 0.8 * w));
      tmp.desired.lerp(tmp.rd, tmp.post);
      tmp.look.lerp(tmp.rl, tmp.post);
    } else if (tmp.post > 0.01) {
      const top = runner.ranking().slice(0, 3);
      tmp.c.set(0, 0, 0);
      let ms = 0;
      for (const seat of top) {
        tmp.c.x += frameShared.pos[seat * 3]!; tmp.c.y += frameShared.pos[seat * 3 + 1]!; tmp.c.z += frameShared.pos[seat * 3 + 2]!;
        ms += frameShared.s[seat]!;
      }
      tmp.c.multiplyScalar(1 / Math.max(1, top.length));
      frameAt(path, ms / Math.max(1, top.length), tmp.fr);
      tmp.rd.copy(tmp.c).addScaledVector(tmp.fr.t, 6.0).addScaledVector(tmp.fr.u, 1.5);
      // the results panel sits on the right: aim to the screen-right of the group
      // (-r when facing back up the track) so the seals stand in the left third
      tmp.rl.copy(tmp.c).addScaledVector(tmp.fr.u, 0.9).addScaledVector(tmp.fr.r, -3.4);
      tmp.desired.lerp(tmp.rd, tmp.post);
      tmp.look.lerp(tmp.rl, tmp.post);
    }

    // in the dive tube the camera sits straight behind the seal along ITS tangent: the tube drops steeply
    // under the lake, and a point 4 m back along the route would be metres above the glass
    if (diving && tmp.post < 0.01) {
      tmp.desired.copy(tmp.fa.p).addScaledVector(tmp.fa.r, lat).addScaledVector(tmp.fa.t, -DIVE_BACK).addScaledVector(tmp.fa.u, tmp.height);
    }
    // the follow smooths the camera's OFFSET from the seal's ground point, not its world position:
    // a world-space spring trails v/k metres behind at race speed (the seal shrank on the fast
    // stretches); smoothing the offset keeps the framing constant at any speed and still eases turns
    // the zigzag spiral: through the Ice Canyon helix the aim turns toward the helix centre and a little down,
    // and the camera moves a touch outward and up, so the low curb, the drop and the lower levels read on the
    // right of the frame with the seal in its left third; eased in and out over the zigzag. The frame guard below still pulls the aim back if the seal
    // ever leaves the lower-middle box.
    if (tmp.spiral === undefined) tmp.spiral = path.data.style === 'canyon' ? spiralCentre(path) : null;
    const inSpiral = !!tmp.spiral && follow && !diving && sectionKindAt(path, mainSOf(path, s)) === 'zigzag';
    tmp.pit += ((inSpiral ? 1 : 0) - tmp.pit) * (1 - Math.exp(-1.5 * dt));
    if (tmp.spiral && tmp.pit > 0.001) {
      const c = tmp.spiral.c;
      tmp.rd.set(c.x, tmp.anchor.y - SPIRAL_DIP, c.z);
      tmp.look.lerp(tmp.rd, SPIRAL_AIM * tmp.pit);
      tmp.rl.set(tmp.desired.x - c.x, 0, tmp.desired.z - c.z).normalize();
      tmp.desired.addScaledVector(tmp.rl, SPIRAL_OUT * tmp.pit);
      tmp.desired.y += SPIRAL_UP * tmp.pit;
    }
    // Glacier Run bends (in a turn the outer lanes left the frame): the same framing as the zigzag
    // spiral, weighted by how tight the bend is: the aim turns toward the bend's centre, the camera moves out and up,
    // the view widens, so every lane of the bend stays in view. Ice Canyon keeps its own (bend stays 0 there).
    const kAbs = Math.abs(tmp.kSm);
    const bendOn = path.data.style !== 'canyon' && follow && !diving && !onBranch ? Math.min(1, kAbs * 16) : 0;
    tmp.bend += (bendOn - tmp.bend) * (1 - Math.exp(-1.5 * dt));
    // the pull fades with the (smoothed) curvature itself, not only with the slow bend weight: coming out of the
    // hairpin the weight was still ~0.5 while the curvature crossed zero, and every sign flip threw the aim 4 m and the
    // camera 1.6 m to the other side (the "shake" at the hairpin exit: the heading rocked 4-7 degrees)
    const bendW = tmp.bend * Math.min(1, kAbs * 16);
    if (bendW > 0.001 && kAbs > 1e-4) {
      const r = Math.min(400, 1 / kAbs);
      tmp.rd.copy(tmp.fa.p).addScaledVector(tmp.fa.r, Math.sign(tmp.kSm) * r);
      tmp.rd.y = tmp.anchor.y - SPIRAL_DIP;
      // aim: toward the centre, but never far (a wide bend's centre is far off)
      tmp.rl.copy(tmp.rd).sub(tmp.look);
      const dl = tmp.rl.length();
      if (dl > 1e-3) tmp.look.addScaledVector(tmp.rl, Math.min(SPIRAL_AIM * dl, 4) / dl * bendW);
      tmp.rl.set(tmp.desired.x - tmp.rd.x, 0, tmp.desired.z - tmp.rd.z).normalize();
      tmp.desired.addScaledVector(tmp.rl, SPIRAL_OUT * 1.6 * bendW);
      tmp.desired.y += (SPIRAL_UP + 0.5) * bendW;
    }
    // frame guard: if the seal left the lower-middle of the last frame, ease the aim toward it until it is back
    if (follow && !diving && tmp.post < 0.01 && pre === 0 && tmp.cine < 0.01) {
      tmp.ndc.copy(tmp.anchor).addScaledVector(tmp.fa.u, 0.4).project(camera);
      // the zigzag spiral lets the seal sit further left (its left third), so the view can turn into the pit
      // in the spiral and the scenic stretches the seal must stay well above the bottom HUD
      const tightView = Math.max(tmp.pit, tmp.vista, tmp.bend);
      const out = Math.abs(tmp.ndc.x) > 0.3 + 0.15 * tmp.pit || tmp.ndc.y > 0.1 || tmp.ndc.y < -0.66 + 0.2 * tightView || tmp.ndc.z > 1;
      // debug: where the player's seal sits on screen (frame checks)
      (window as unknown as { __sealSealNdc?: number[] }).__sealSealNdc = [+tmp.ndc.x.toFixed(2), +tmp.ndc.y.toFixed(2), tmp.ndc.z > 1 ? 1 : 0];
      tmp.guard += ((out ? 1 : 0) - tmp.guard) * (1 - Math.exp(-(out ? 10 : 2) * dt));
      if (tmp.guard > 0.001) {
        tmp.rl.copy(tmp.anchor).addScaledVector(tmp.fa.t, 5 - 2 * tightView).addScaledVector(tmp.fa.u, 0.6);
        tmp.look.lerp(tmp.rl, tmp.guard * (0.75 + 0.25 * tightView));
      }
    }
    tmp.desired.sub(tmp.anchor);
    tmp.look.sub(tmp.anchor);
    if (!tmp.init) {
      tmp.off.copy(tmp.desired);
      tmp.lookOff.copy(tmp.look);
      tmp.init = true;
    }
    tmp.off.lerp(tmp.desired, 1 - Math.exp(-10 * dt));
    tmp.lookOff.lerp(tmp.look, 1 - Math.exp(-9 * dt));
    // out of a dive: once the seal is back on the main road, a camera still trailing under the lake cuts
    // straight up to its place behind the seal (easing it up crossed the dark band between the water sheet
    // and the road's underside for several frames)
    if (tmp.diveB && frameShared.diveCam === 1 && frameShared.route[PLAYER_SEAT] === 0) {
      tmp.off.copy(tmp.desired);
      tmp.lookOff.copy(tmp.look);
    }
    camera.position.copy(tmp.anchor).add(tmp.off);
    tmp.curLook.copy(tmp.anchor).add(tmp.lookOff);

    // a dive hole: the camera never stops inside the ice / road layer (between the water sheets and the snow on
    // top it saw the road's dark underside for a frame): it steps through to the seal's side of it
    if (tmp.diveB) {
      const db = tmp.diveB;
      const onB = frameShared.route[PLAYER_SEAT] === db.id;
      const l = onB ? s - db.id * ROUTE_BASE : db.length;
      const sy = frameAt(path, l < db.length / 2 ? db.fromS : db.toS, tmp.fr).p.y;
      const y = camera.position.y;
      // the whole lake slab (ice, road and snow on top), not just its top: inside it the screen went white
      if (y > sy - 1.6 && y < sy + 1.0) camera.position.y = tmp.anchor.y > sy - 0.2 ? sy + 1.0 : sy - 1.6;
    }

    // cinematic shots (cameraShots.ts): the start flyover over the countdown and the finish shot when YOU cross.
    // Neither runs while you race: the flyover ends before GO and the finish shot starts at your own finish.
    tmp.cine = 0;
    {
      const st = runner.state;
      if (tmp.flyOn === null) tmp.flyOn = motion && !view && st.phase === 'countdown' && st.tick < COUNTDOWN_START_MAX;
      const tc = st.phase === 'countdown' ? st.tick / TICK_HZ + (runner.running ? frameShared.alpha / TICK_HZ : 0) : CINE.FLY_END;
      const flyWant = tmp.flyOn && !tmp.skip && motion ? 1 - smooth01((tc - CINE.FLY_BLEND) / (CINE.FLY_END - CINE.FLY_BLEND)) : 0;
      // skipped: ease out over about a quarter second; otherwise the timeline itself is smooth
      tmp.fly = flyWant >= tmp.fly ? flyWant : tmp.fly + (flyWant - tmp.fly) * (1 - Math.exp(-(tmp.skip ? 9 : 30) * dt));
      if (tmp.fly > 0.001) {
        flyoverPose(path, runner, s, lat, Math.min(1, tc / CINE.FLY_END), tmp.anchor, tmp.cinePos, tmp.cineLook, tmp.fq);
        camera.position.lerp(tmp.cinePos, tmp.fly);
        tmp.curLook.lerp(tmp.cineLook, tmp.fly);
        tmp.cine = tmp.fly;
      }
      // finish: the first frame your seal has a finish tick (not a remount long after it)
      const fin = me.finishTick;
      if (fin >= 0 && tmp.finTick !== fin) {
        tmp.finTick = fin;
        tmp.finT = 0;
        tmp.finMode = motion && !view && st.tick - fin <= 6 ? 1 : 0;
        tmp.finSide = lat >= 0 ? -1 : 1;
        tmp.rival = -1;
        tmp.finLookInit = false;
        if (tmp.finMode) {
          // a photo finish: another seal crossed within a third of a second, or is about to
          const L = runner.config.track.length / 1000;
          let best = Infinity;
          for (const o of st.seals) {
            if (o.seat === PLAYER_SEAT) continue;
            const gap = o.finishTick >= 0 ? Math.abs(o.finishTick - fin) / TICK_HZ : o.route === 0 ? (L - o.s / 1000) / Math.max(8, (o.v * TICK_HZ) / 1000) : Infinity;
            if (gap >= 0 && gap <= CINE.PHOTO_GAP_S && gap < best) { best = gap; tmp.rival = o.seat; }
          }
          if (tmp.rival >= 0) tmp.finMode = 2;
        }
      }
      if (fin < 0) tmp.finTick = -1;
      if (tmp.finTick >= 0 && tmp.finMode > 0) {
        tmp.finT += dt;
        const w = (1 - smooth01((tmp.finT - CINE.FIN_HOLD) / CINE.FIN_BLEND)) * (1 - tmp.post);
        if (w > 0.001) {
          const rs = tmp.rival >= 0 ? frameShared.s[tmp.rival]! : s;
          finishCam(path, runner, tmp.finMode === 2, tmp.finSide, tmp.rival, tmp.finMode === 2 ? (s + rs) / 2 : s, tmp.anchor, tmp.finT, tmp.cinePos, tmp.cineLook, tmp.fq);
          if (!tmp.finLookInit) { tmp.finLook.copy(tmp.cineLook); tmp.finLookInit = true; }
          tmp.finLook.lerp(tmp.cineLook, 1 - Math.exp(-18 * dt));
          camera.position.lerp(tmp.cinePos, w);
          tmp.curLook.lerp(tmp.finLook, w);
          tmp.cine = Math.max(tmp.cine, w);
        }
        tmp.finW = w;
      } else tmp.finW = 0;
    }
    camera.lookAt(tmp.curLook);

    // dive tunnels: is the camera itself under the lake surface? (the lighting's underwater look follows it)
    {
      const r = frameShared.route[PLAYER_SEAT]!;
      const b = r > 0 ? path.branches[r - 1] : undefined;
      if (b?.kind === 'dive') tmp.diveB = b;
      const db = tmp.diveB;
      if (db) {
        const l = b === db ? s - db.id * ROUTE_BASE : db.length;
        const sy = frameAt(path, l < db.length / 2 ? db.fromS : db.toS, tmp.fr).p.y;
        frameShared.diveCam = camera.position.y < sy ? 1 : 0;
        if (b !== db && frameShared.diveCam === 0) { tmp.diveB = null; frameShared.diveCam = -1; }
      } else frameShared.diveCam = -1;
    }

    // slight FOV kick while boosting (plus a touch with raw speed)
    tmp.boost += ((me.boostTicksLeft > 0 ? 1 : 0) - tmp.boost) * (1 - Math.exp(-5 * dt));
    const speed = frameShared.speed[PLAYER_SEAT]!;
    // the Glacier BONUS vista: the view widens a little (lookZone 'bonus' weight, eased)

    // boost: +7 degrees, easing in and back out (tmp.boost and the fov both ease)
    const chaseFov = BASE_FOV + dist.fov + (view ? 3 : 0) + tmp.boost * 7 + Math.min(SPEED_FOV_MAX, Math.max(0, speed - SPEED_FOV_FROM) * SPEED_FOV_PER) + tmp.vista * 5 + tmp.pit * 6 + tmp.bend * 6 + tmp.kick * 6 + tmp.air * 3;
    // the cinematic shots have their own lens (flyover a touch wide, the finish long and low)
    const cineFov = tmp.finW > 0.001 ? (tmp.finMode === 2 ? CINE.PHOTO_FOV : CINE.FIN_FOV) : CINE.FLY_FOV;
    const fov = chaseFov + (cineFov - chaseFov) * tmp.cine;
    // a cut into a cinematic shot takes its lens at once; everything else eases
    if (tmp.cine > 0.98) {
      if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = fov; camera.updateProjectionMatrix(); }
    } else if (Math.abs(camera.fov - fov) > 0.01) {
      camera.fov += (fov - camera.fov) * (1 - Math.exp(-3 * dt));
      camera.updateProjectionMatrix();
    }
    // LOOK: additive impact shake (bumps, hits, landings) plus a faint buzz while boosting
    applyCameraShake(camera, dt, tmp.post > 0.5 || tmp.cine > 0.5 ? 0 : Math.min(1, tmp.boost));
    // a slight roll into bends, from the seal's sideways acceleration (v² x curvature): about 2 degrees at most
    {
      const sc = tmp.kSm;
      const rollWant = motion && !view && !diving && !onBranch ? Math.max(-ROLL_MAX, Math.min(ROLL_MAX, -speed * speed * sc * ROLL_PER_ACC)) * (1 - tmp.post) * (1 - tmp.cine) : 0;
      tmp.roll += (rollWant - tmp.roll) * (1 - Math.exp(-3 * dt));
      if (Math.abs(tmp.roll) > 1e-4) { camera.rotateZ(tmp.roll); camera.updateMatrixWorld(); }
    }
  }, -0.5);

  return null;
}

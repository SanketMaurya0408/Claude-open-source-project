/**
 * Stage pose persistence, Character Studio -> main view synchronization,
 * and Reset & mirror behavior tests.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as THREE from "three";
import { AppSettingsStore, normalizeSettings } from "../settings/appSettings";
import {
  normalizeCharacterSeat,
  normalizeCharacterStagePose,
  stagePoseKey,
} from "../shared/character/stagePose";
import { PoseBuffer } from "../src/character/animation/PoseBuffer";
import { PoseEditor } from "../src/character/editor/PoseEditor";
import type { BoneEntry } from "../shared/character/profile";
import type { HumanoidSlot } from "../shared/character/humanoid";
import type { PmxModel } from "../src/character/loaders/pmxTypes";

function makeStubPoseEditor() {
  const rootBone = new THREE.Bone();
  rootBone.name = "center";
  const armBone = new THREE.Bone();
  armBone.name = "leftArm";
  rootBone.add(armBone);
  const legBone = new THREE.Bone();
  legBone.name = "leftLeg";
  rootBone.add(legBone);
  const bones = [rootBone, armBone, legBone];
  const boneIndexByName = new Map(bones.map((b, i) => [b.name, i]));
  const skeleton = new THREE.Skeleton(bones);
  const mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  mesh.add(rootBone);
  mesh.bind(skeleton);

  const model = {
    mesh,
    bones,
    boneIndexByName,
    boneInfos: [
      { name: "center", englishName: "center", parentIndex: -1, position: new THREE.Vector3(0, 10, 0) },
      { name: "leftArm", englishName: "leftArm", parentIndex: 0, position: new THREE.Vector3(2, 13, 0) },
      { name: "leftLeg", englishName: "leftLeg", parentIndex: 0, position: new THREE.Vector3(1, 9, 0) },
    ],
    rig: { bones: [] },
    materials: [],
    vertexMorphs: new Map(),
    boneMorphs: new Map(),
    groupMorphs: new Map(),
  } as unknown as PmxModel;

  const pose = new PoseBuffer(model);
  const slots: HumanoidSlot[] = ["CENTER", "LEFT_UPPER_ARM", "LEFT_UPPER_LEG"];
  const catalog: BoneEntry[] = bones.map((b, idx) => ({
    name: b.name,
    englishName: b.name,
    parent: idx === 0 ? null : "center",
    category: "body",
    slot: slots[idx],
    rotatable: true,
    translatable: idx === 0,
    drivenBy: "animation",
    deforms: true,
  }));
  const humanoid = {
    CENTER: { bone: "center" },
    LEFT_UPPER_ARM: { bone: "leftArm" },
    LEFT_UPPER_LEG: { bone: "leftLeg" },
  };
  const bindRotations = new Map(bones.map((b) => [b.name, b.quaternion.clone()]));
  const stubEl = {
    style: {},
    addEventListener() {},
    removeEventListener() {},
    setPointerCapture() {},
    releasePointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
    ownerDocument: { addEventListener() {}, removeEventListener() {} },
  } as unknown as HTMLElement;

  const editor = new PoseEditor({
    model,
    pose,
    catalog,
    humanoid,
    facing: 1,
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    domElement: stubEl,
    physics: null,
    bindRotations,
  });

  return { editor, pose };
}

test("stagePose validators normalize sofa relaxed seating and reject malformed payloads", () => {
  assert.deepEqual(
    normalizeCharacterSeat({ seat: "sofa", style: "relaxed", side: -1 }),
    { seat: "sofa", style: "relaxed", side: -1 },
  );
  // Invalid style for sofa falls back to sofa's default ("relaxed").
  assert.deepEqual(
    normalizeCharacterSeat({ seat: "sofa", style: "bogus", side: 1 }),
    { seat: "sofa", style: "relaxed", side: 1 },
  );
  assert.equal(normalizeCharacterSeat({ seat: "invalid_seat", style: "relaxed" }), null);
  assert.equal(normalizeCharacterSeat(null), null);

  const validStage = normalizeCharacterStagePose({
    ownership: "BLENDED",
    blendAmount: 0.6,
    data: {
      version: 2,
      space: "bind",
      bones: { "slot:LEFT_UPPER_ARM": [0, 0, 0.25, 0.968], bad: [1, 2, Number.NaN, 1] },
      translations: { "slot:CENTER": [0, -3.5, 0] },
    },
  });
  assert.ok(validStage);
  assert.equal(validStage.ownership, "BLENDED");
  assert.equal(validStage.blendAmount, 0.6);
  assert.deepEqual(Object.keys(validStage.data?.bones || {}), ["slot:LEFT_UPPER_ARM"]);
  assert.deepEqual(validStage.data?.translations?.["slot:CENTER"], [0, -3.5, 0]);
  assert.notEqual(
    stagePoseKey({ seat: "sofa", style: "relaxed", side: 1 }, validStage),
    stagePoseKey(null, null),
  );
});

test("AppSettingsStore persists and clears character seat and stagePose across restarts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myra-stage-pose-"));
  try {
    const store1 = new AppSettingsStore(dir);
    await store1.initialize();
    const updated = await store1.update({
      character: {
        seat: { seat: "sofa", style: "relaxed", side: 1 },
        stagePose: { ownership: "BLENDED", blendAmount: 0.6 },
      },
    });
    assert.deepEqual(updated.character.seat, { seat: "sofa", style: "relaxed", side: 1 });
    assert.deepEqual(updated.character.stagePose, { ownership: "BLENDED", blendAmount: 0.6 });

    const store2 = new AppSettingsStore(dir);
    const reloaded = await store2.initialize();
    assert.deepEqual(reloaded.character.seat, { seat: "sofa", style: "relaxed", side: 1 });
    assert.deepEqual(reloaded.character.stagePose, { ownership: "BLENDED", blendAmount: 0.6 });

    const cleared = await store2.update({ character: { seat: null, stagePose: null } });
    assert.equal(cleared.character.seat, null);
    assert.equal(cleared.character.stagePose, null);

    // Partial settings updates preserve existing seat unless explicitly changed.
    await store2.update({ character: { seat: { seat: "sofa", style: "relaxed", side: -1 } } });
    const afterOtherPatch = await store2.update({ character: { eyeFollowCursor: false } });
    assert.deepEqual(afterOtherPatch.character.seat, { seat: "sofa", style: "relaxed", side: -1 });
    assert.equal(normalizeSettings({}).character.seat, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PoseEditor resetLimb, resetBody, setBlendAmount, and immediate setOwnership behave deterministically", () => {
  const { editor, pose } = makeStubPoseEditor();
  let emitCount = 0;
  editor.subscribe(() => {
    emitCount += 1;
  });

  // Start a pose transition, then reset one limb: cleared limb must not keep animating back.
  editor.apply(
    {
      version: 2,
      space: "bind",
      bones: {
        "slot:LEFT_UPPER_ARM": [0, 0, 0.35, 0.936],
        "slot:LEFT_UPPER_LEG": [0.35, 0, 0, 0.936],
      },
    },
    { duration: 1.0 },
  );
  assert.equal(editor.transitioning, true);
  editor.resetLimb("leftArm");
  editor.update(0.5);
  assert.equal(pose.getUserRotation("leftArm"), undefined);

  // resetBody cancels active transitions and clears all bones.
  editor.resetBody();
  assert.equal(editor.transitioning, false);
  editor.update(0.5);
  assert.equal(pose.userBones.length, 0);

  // setBlendAmount emits UI notifications; immediate setOwnership snaps weights right away.
  const beforeEmit = emitCount;
  editor.setBlendAmount(0.42);
  assert.equal(editor.blendAmount, 0.42);
  assert.ok(emitCount > beforeEmit);

  editor.setOwnership("BLENDED", true);
  assert.equal(pose.userWeight, 1);
  assert.ok(Math.abs(pose.aiWeight - 0.42) < 1e-6);
});

test("Character Studio PosePanel and main UnknownAiCoreVisualizer wire Reset & Mirror and stage pose sync", () => {
  const posePanelSrc = fs.readFileSync(path.join(process.cwd(), "src/components/character/PosePanel.tsx"), "utf8");
  const visualizerSrc = fs.readFileSync(path.join(process.cwd(), "src/components/UnknownAiCoreVisualizer.tsx"), "utf8");
  const studioSrc = fs.readFileSync(path.join(process.cwd(), "src/components/character/CharacterStudio.tsx"), "utf8");

  // Reset body must not keep a permanent tone="danger" border that makes it look permanently selected.
  const resetMirrorBlock = posePanelSrc.slice(
    posePanelSrc.indexOf('<Section title="Reset & mirror">'),
    posePanelSrc.indexOf("<SeatSection"),
  );
  assert.doesNotMatch(resetMirrorBlock, /tone="danger"/);
  assert.match(resetMirrorBlock, /triggerResetAction/);
  assert.match(posePanelSrc, /changeSide/);

  // Main 3D character screen enables persisted + live stage pose sync; Character Studio updates it.
  assert.match(visualizerSrc, /applySavedStagePose/);
  assert.match(visualizerSrc, /liveSyncStagePose/);
  assert.match(studioSrc, /persistStagePose/);
});

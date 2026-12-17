import type { AppSettings, AppSettingsPatch } from "../../lib/appApi";
import type { UnknownAiSettings } from "../../lib/settingsStore";
import { Choice, Group, Note, Row, ToggleRow } from "./SettingsUi";

export function PersonalitySection({
  app,
  patch,
  onLocalChange,
  assistantName = "Unknown AI",
}: {
  app: AppSettings;
  patch: (p: AppSettingsPatch) => void;
  settings: UnknownAiSettings;
  onLocalChange: (patch: Partial<UnknownAiSettings>) => void;
  assistantName?: string;
}) {
  const personality = app.personality || {
    mode: "unfiltered_companion",
    profanityEnabled: true,
    friendlyRoasting: true,
    sarcasmEnabled: true,
    darkHumorEnabled: true,
    adultConversationMode: true,
    naturalLanguageMode: true,
    toneMatching: true,
    unnecessaryRefusals: false,
  };

  const update = (changes: Partial<typeof personality>) => {
    patch({ personality: { ...personality, ...changes } });
    if (changes.mode) onLocalChange({ personalityMode: changes.mode });
    if (changes.profanityEnabled !== undefined) onLocalChange({ profanityEnabled: changes.profanityEnabled });
    if (changes.friendlyRoasting !== undefined) onLocalChange({ friendlyRoasting: changes.friendlyRoasting });
    if (changes.sarcasmEnabled !== undefined) onLocalChange({ sarcasmEnabled: changes.sarcasmEnabled });
    if (changes.darkHumorEnabled !== undefined) onLocalChange({ darkHumorEnabled: changes.darkHumorEnabled });
    if (changes.adultConversationMode !== undefined) onLocalChange({ adultConversationMode: changes.adultConversationMode });
    if (changes.naturalLanguageMode !== undefined) onLocalChange({ naturalLanguageMode: changes.naturalLanguageMode });
    if (changes.toneMatching !== undefined) onLocalChange({ toneMatching: changes.toneMatching });
    if (changes.unnecessaryRefusals !== undefined) onLocalChange({ unnecessaryRefusals: changes.unnecessaryRefusals });
  };

  return (
    <div className="space-y-5">
      <Group title="Conversational Persona Mode" hint={`Configure ${assistantName}'s conversational style, humor, and boundaries.`}>
        <Row label="Persona Mode" description="Sets the baseline conversational attitude and freedom of expression.">
          <Choice
            value={personality.mode}
            options={[
              ["unfiltered_companion", "Unfiltered (18+)"],
              ["balanced", "Balanced"],
              ["professional", "Professional"],
            ]}
            onChange={(m) => update({ mode: m })}
            label="Personality Mode"
          />
        </Row>
      </Group>

      <Group title="Conversational Freedom & Attitude" hint="Customize language freedom, playful humor, and verbal boundaries.">
        <ToggleRow
          label="Casual Profanity & Slang"
          description="Allows natural swearing and informal language in casual situations without moralizing."
          checked={personality.profanityEnabled}
          onChange={(v) => update({ profanityEnabled: v })}
        />
        <ToggleRow
          label="Friendly Roasting & Playful Banter"
          description={`${assistantName} responds to insults with witty comebacks and playful teasing ('Haha, and yet you keep coming back!').`}
          checked={personality.friendlyRoasting}
          onChange={(v) => update({ friendlyRoasting: v })}
        />
        <ToggleRow
          label="Sarcasm & Dry Wit"
          description="Allows clever sarcasm, ironic comments, and sharp comebacks."
          checked={personality.sarcasmEnabled}
          onChange={(v) => update({ sarcasmEnabled: v })}
        />
        <ToggleRow
          label="Dark Humour"
          description="Allows satirical dark humor about tech, absurdities, and daily life."
          checked={personality.darkHumorEnabled}
          onChange={(v) => update({ darkHumorEnabled: v })}
        />
        <ToggleRow
          label="Natural Hinglish & Street Slang"
          description="Fluid blend of Hindi, English, and street-smart Hinglish ('bhai', 'chill kar', 'scene sorted hai')."
          checked={personality.naturalLanguageMode}
          onChange={(v) => update({ naturalLanguageMode: v })}
        />
        <ToggleRow
          label="Tone Matching & Assertive Defense"
          description="Matches your conversational vibe and assertively defends your position with facts."
          checked={personality.toneMatching}
          onChange={(v) => update({ toneMatching: v })}
        />
      </Group>

      <Group title="Adult Lifestyle & Discussions (18+)" hint="Uncensored mature topics, dating, relationships, sexual health, and navigation for consenting adults.">
        <ToggleRow
          label="Adult Conversation Mode"
          description="Enables non-graphic sexual discussions, relationships, adult lifestyle topics, and requested adult website navigation."
          checked={personality.adultConversationMode}
          onChange={(v) => update({ adultConversationMode: v })}
        />
        <ToggleRow
          label="Remove Unnecessary Application Refusals"
          description="Strips redundant application-level refusals on harmless banter, mature humor, and adult chat."
          checked={!personality.unnecessaryRefusals}
          onChange={(v) => update({ unnecessaryRefusals: !v })}
        />
      </Group>

      <Note>
        <b>Strict Ethical & Security Boundary:</b> Adult companion features are restricted exclusively to consenting adults (18+). Under no circumstances will {assistantName} ever sexualize or discuss minors. Computer security, tool authorization gates, and confirmation for destructive actions remain 100% active.
      </Note>
    </div>
  );
}

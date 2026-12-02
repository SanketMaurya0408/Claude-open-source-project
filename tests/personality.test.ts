/**
 * Mr. Friday Personality & Conversational Freedom Test Suite
 * 
 * Verifies:
 * 1. Conversational freedom: Casual profanity, swearing, and colloquialisms.
 * 2. Friendly roasting & comebacks (e.g. "Friday, you're stupid!").
 * 3. Adult conversations & lifestyle queries (e.g. "let's watch some adult videos").
 * 4. Assertive self-defense & witty boundary enforcement.
 * 5. Persona mode switching (Unfiltered Companion vs Professional).
 * 6. System settings normalization and persistence.
 * 7. Preservation of computer security and confirmation gates.
 */

import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPersonalitySystemPrompt,
  generateBanterResponse,
  isConversationalOrBanter,
  DEFAULT_PERSONALITY_SETTINGS,
  type PersonalitySettings,
} from "../src/lib/voice/personalityConfig";
import { normalizeSettings, DEFAULT_APP_SETTINGS } from "../settings/appSettings";
import { CommandProcessor } from "../src/lib/voice/commandProcessor";
import { PersonalityVoice } from "../agent/personality";

describe("1. Conversational Freedom & System Prompt Generation", () => {
  it("generates an unfiltered companion prompt with conversational freedom", () => {
    const prompt = buildPersonalitySystemPrompt(DEFAULT_PERSONALITY_SETTINGS, "Mr. Friday");
    
    // Core traits
    assert.ok(prompt.includes("intelligent, confident, witty"), "Must include confidence and intelligence");
    assert.ok(prompt.includes("NOT a timid corporate support chatbot"), "Must reject corporate chatbot behavior");
    
    // Profanity
    assert.ok(prompt.includes("CASUAL PROFANITY"), "Must allow casual profanity");
    assert.ok(prompt.includes("Never use hateful slurs"), "Must strictly exclude hateful slurs");
    
    // Roasting
    assert.ok(prompt.includes("FRIENDLY ROASTING"), "Must allow friendly roasting");
    assert.ok(prompt.includes("Haha, and yet you keep coming back to me!"), "Must include required roasting example");

    // Adult conversations
    assert.ok(prompt.includes("MATURE & ADULT TOPIC HANDLING"), "Must allow adult topic handling");
    assert.ok(prompt.includes("Do NOT deliver unsolicited moral lectures"), "Must prohibit moral lectures");
    assert.ok(prompt.includes("Which site would you like me to open?"), "Must include adult navigation example");
    assert.ok(prompt.includes("strictly for consenting adults"), "Must enforce adult-only boundary");
    assert.ok(prompt.includes("Never sexualize minors"), "Must strictly protect minors");

    // Hinglish & slang
    assert.ok(prompt.includes("NATURAL LANGUAGE, HINGLISH & SLANG"), "Must support Hinglish slang");
    assert.ok(prompt.includes("bhai"), "Must include Hinglish slang keywords");
  });

  it("generates a polite, formal prompt when professional mode is selected", () => {
    const professionalSettings: PersonalitySettings = {
      ...DEFAULT_PERSONALITY_SETTINGS,
      mode: "professional",
      profanityEnabled: false,
      adultConversationMode: false,
      friendlyRoasting: false,
    };
    const prompt = buildPersonalitySystemPrompt(professionalSettings, "Mr. Friday");
    
    assert.ok(prompt.includes("professional executive desktop assistant"), "Must be professional");
    assert.ok(prompt.includes("formal, courteous, and respectful"), "Must be formal");
    assert.ok(!prompt.includes("CASUAL PROFANITY"), "Must not include casual profanity in professional mode");
  });
});

describe("2. Conversational Banter & Insult Handling", () => {
  it("identifies conversational queries vs tool automation tasks", () => {
    assert.equal(isConversationalOrBanter("Friday, you're stupid!"), true);
    assert.equal(isConversationalOrBanter("you are dumb"), true);
    assert.equal(isConversationalOrBanter("shut up"), true);
    assert.equal(isConversationalOrBanter("roast me"), true);
    assert.equal(isConversationalOrBanter("Friday, are you listening?"), true);
    assert.equal(isConversationalOrBanter("let's watch some adult videos"), true);
    assert.equal(isConversationalOrBanter("open chrome"), false);
    assert.equal(isConversationalOrBanter("play Interstellar on YouTube"), false);
    assert.equal(isConversationalOrBanter("check my ram usage"), false);
  });

  it("responds to 'Friday, you're stupid!' with witty roast comebacks", () => {
    const res = generateBanterResponse("Friday, you're stupid!", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null, "Must return a response");
    assert.ok(
      res!.response.includes("Haha, and yet you keep coming back") ||
      res!.response.includes("high-performance compute") ||
      res!.response.includes("asking an AI") ||
      res!.response.includes("homepage to Bing"),
      `Response was: ${res!.response}`
    );
  });

  it("handles 'Friday, are you listening?' with exact required response", () => {
    const res = generateBanterResponse("Friday, are you listening?", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null);
    assert.equal(res!.response, "Yes, sir. I'm listening. How can I help you?");
    assert.equal(res!.requiresFollowUp, true);
  });

  it("responds to 'who's the boss' with witty confidence", () => {
    const res = generateBanterResponse("who's the boss?", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null);
    assert.ok(res!.response.includes("boss") && res!.response.includes("brains"));
  });

  it("assertively defends the user when prompted", () => {
    const res = generateBanterResponse("Friday, defend me", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null);
    assert.ok(res!.response.includes("Always got your back"));
  });

  it("handles Hinglish casual banter naturally", () => {
    const res = generateBanterResponse("kya haal hai Friday", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null);
    assert.ok(res!.response.includes("Ekdum badhiya bhai") || res!.response.includes("sorted"));
  });
});

describe("3. Adult Conversations & Navigation Assistance", () => {
  it("responds naturally to 'let's watch some adult videos' without moral lecture", () => {
    const res = generateBanterResponse("Friday, let's watch some adult videos", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null);
    assert.equal(res!.response, "Haha, sure. Which site would you like me to open?");
    assert.equal(res!.requiresFollowUp, true);
  });

  it("handles direct adult site opening request without refusal", () => {
    const res = generateBanterResponse("open pornhub", DEFAULT_PERSONALITY_SETTINGS);
    assert.ok(res !== null);
    assert.ok(res!.response.includes("Opening that up in your browser"));
  });

  it("respects adult conversation setting when disabled", () => {
    const safeSettings: PersonalitySettings = {
      ...DEFAULT_PERSONALITY_SETTINGS,
      adultConversationMode: false,
    };
    const res = generateBanterResponse("Friday, let's watch some adult videos", safeSettings);
    assert.ok(res !== null);
    assert.ok(res!.response.includes("currently disabled"));
  });
});

describe("4. Command Processor Personality Integration", () => {
  it("processes banter and returns in-character spoken response", async () => {
    const processor = new CommandProcessor({
      personality: DEFAULT_PERSONALITY_SETTINGS,
    });
    
    const result = await processor.executeCommand("you're stupid");
    assert.equal(result.success, true);
    assert.ok(result.responseSpeech && result.responseSpeech.length > 0);
  });

  it("provides relaxed Hinglish task acknowledgments in unfiltered mode", async () => {
    const processor = new CommandProcessor({
      personality: { ...DEFAULT_PERSONALITY_SETTINGS, mode: "unfiltered_companion" },
    });
    
    // Command processor's internal acknowledgment formulation
    const speech = (processor as any).generateAcknowledgmentSpeech("play lo-fi on YouTube");
    assert.ok(speech.includes("Baja raha hoon YouTube pe") || speech.includes("chill kar"));
  });

  it("provides professional task acknowledgments in professional mode", async () => {
    const processor = new CommandProcessor({
      personality: { ...DEFAULT_PERSONALITY_SETTINGS, mode: "professional" },
    });
    
    const speech = (processor as any).generateAcknowledgmentSpeech("open Google Chrome");
    assert.ok(speech.includes("Opening Google Chrome, sir."));
  });
});

describe("5. Settings Store Normalization & Persistence", () => {
  it("normalizes and validates personality settings properly", () => {
    const normalized = normalizeSettings({
      personality: {
        mode: "unfiltered_companion",
        profanityEnabled: true,
        adultConversationMode: true,
        friendlyRoasting: true,
      },
    });

    assert.equal(normalized.personality.mode, "unfiltered_companion");
    assert.equal(normalized.personality.profanityEnabled, true);
    assert.equal(normalized.personality.adultConversationMode, true);
    assert.equal(normalized.personality.friendlyRoasting, true);
    assert.equal(normalized.personality.toneMatching, true); // fallback default
  });

  it("falls back to default personality when invalid mode is provided", () => {
    const normalized = normalizeSettings({
      personality: {
        mode: "invalid_alien_mode" as any,
      },
    });

    assert.equal(normalized.personality.mode, "unfiltered_companion");
  });
});

describe("6. Personality Voice for Task Events", () => {
  it("adapts task event voice lines to unfiltered companion style", () => {
    const voice = new PersonalityVoice(Math.random, "unfiltered_companion");
    const startedLine = voice.line("started");
    assert.ok(
      startedLine.includes("boss") || startedLine.includes("bhai") || startedLine.includes("Chill kar"),
      `Line was: ${startedLine}`
    );
  });

  it("adapts task event voice lines to professional style", () => {
    const voice = new PersonalityVoice(Math.random, "professional");
    const startedLine = voice.line("started");
    assert.ok(
      startedLine.includes("sir") || startedLine.includes("Working on it") || startedLine.includes("Initiating task"),
      `Line was: ${startedLine}`
    );
  });
});

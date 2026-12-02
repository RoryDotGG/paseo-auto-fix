import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { Text } from "react-native";
import { type AutofixSettings, autofixSettings } from "../shared/settings";

type Triggers = AutofixSettings["triggers"];
type BooleanKey = {
  [K in keyof AutofixSettings]: AutofixSettings[K] extends boolean ? K : never;
}[keyof AutofixSettings];

const POLL_OPTIONS = [15, 30, 60, 120, 300, 600];
const ATTEMPT_OPTIONS = [1, 2, 3, 4, 5, 10];

const TRIGGERS: { key: keyof Triggers; label: string; hint: string }[] = [
  { key: "ci", label: "Failing CI", hint: "Fix checks that failed once CI has settled." },
  {
    key: "changesRequested",
    label: "Changes requested",
    hint: "Address reviews that request changes.",
  },
  {
    key: "reviewComments",
    label: "Review comments",
    hint: "Address new unresolved review threads and replies in them.",
  },
  {
    key: "issueComments",
    label: "PR conversation comments",
    hint: "Also act on general comments on the PR, outside review threads.",
  },
  {
    key: "mergeConflicts",
    label: "Merge conflicts",
    hint: "Merge the base branch and resolve conflicts, without force pushing.",
  },
];

const BEHAVIOUR: { key: BooleanKey; label: string; hint: string }[] = [
  {
    key: "replyToThreads",
    label: "Reply in threads",
    hint: "Ask the agent to say what changed, or why not, in each thread it handled.",
  },
  {
    key: "resolveThreads",
    label: "Resolve threads",
    hint: "Ask the agent to resolve the threads it addressed.",
  },
  {
    key: "reRequestReview",
    label: "Re-request review",
    hint: "After pushing, re-request review from reviewers who requested changes.",
  },
  {
    key: "ignoreBotComments",
    label: "Ignore bot comments",
    hint: "Skip reviews and comments written by bots.",
  },
  {
    key: "notify",
    label: "Notifications",
    hint: "Notify you when Auto-fix pauses, finishes or needs attention.",
  },
  {
    key: "autoEnableOnPrDetected",
    label: "Enable automatically",
    hint: "Turn Auto-fix on when an agent's branch has an open PR.",
  },
];

function withCurrent(options: number[], current: number) {
  const values = options.includes(current) ? options : [...options, current].sort((a, b) => a - b);
  return values.map((value) => ({ label: String(value), value: String(value) }));
}

export function AutofixSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(autofixSettings);
  const instructions = useRef<SettingsInputHandle>(null);

  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") {
    const message = settings.status === "error" ? settings.error : "The saved settings are invalid.";
    return (
      <SettingsSection title="Auto-fix">
        <SettingsCard>
          <SettingsRow label="Settings unavailable" error={message} />
          <SettingsAction
            label="Reset to defaults"
            actionLabel="Reset"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const { values, revision } = settings;
  const save = (patch: Partial<AutofixSettings>) => void settings.save({ ...values, ...patch }, revision);
  const disabled = settings.saving;

  return (
    <>
      {settings.saveError ? (
        <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text>
      ) : null}

      <SettingsSection title="Polling">
        <SettingsCard>
          <SettingsSelect
            label="Check interval (seconds)"
            hint="How often each watched PR is polled. Minimum 15."
            value={String(values.pollIntervalSeconds)}
            options={withCurrent(POLL_OPTIONS, values.pollIntervalSeconds)}
            disabled={disabled}
            onValueChange={(value) => save({ pollIntervalSeconds: Number(value) })}
          />
          <SettingsSelect
            label="Attempts before pausing"
            hint="Prompts for the same problem before Auto-fix pauses it and asks you."
            value={String(values.maxAttemptsPerSignature)}
            options={withCurrent(ATTEMPT_OPTIONS, values.maxAttemptsPerSignature)}
            disabled={disabled}
            onValueChange={(value) => save({ maxAttemptsPerSignature: Number(value) })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Triggers">
        <SettingsCard>
          {TRIGGERS.map(({ key, label, hint }) => (
            <SettingsSwitch
              key={key}
              label={label}
              hint={hint}
              value={values.triggers[key]}
              disabled={disabled}
              onValueChange={(on) => save({ triggers: { ...values.triggers, [key]: on } })}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Behaviour">
        <SettingsCard>
          {BEHAVIOUR.map(({ key, label, hint }) => (
            <SettingsSwitch
              key={key}
              label={label}
              hint={hint}
              value={values[key]}
              disabled={disabled}
              onValueChange={(on) => save({ [key]: on })}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Custom instructions">
        <SettingsCard>
          <SettingsInput
            ref={instructions}
            label="Extra prompt text"
            hint="Appended to every Auto-fix prompt, for example how to run your tests."
            placeholder="Run npm test before pushing."
            initialValue={values.customInstructions}
            onChangeText={() => {}}
          />
          <SettingsAction
            label="Save instructions"
            actionLabel="Save"
            disabled={disabled}
            onPress={() => save({ customInstructions: instructions.current?.getText() ?? "" })}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

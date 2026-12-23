import {
  type Interaction,
  ChannelType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  type ModalActionRowComponentBuilder,
} from "discord.js";
import type { AppConfig, SessionMode } from "../../types.js";
import { getConfig, isAllowedUser } from "../../config.js";
import type { SessionManager } from "../../claude/sessionManager.js";
import { createSessionButtons } from "../components/closeAllSessionsButton.js";
import { createModeSelect } from "../components/modeButtons.js";
import { type ModelChoice, getModelId, getModelLabel } from "../components/modelSelect.js";
import { createEffortSelect, getEffortLabel, isEffortChoice } from "../components/effortSelect.js";
import { handleSettingsButton, handleAddProjectModal } from "../components/settingsButtons.js";

export function handleInteractionCreate(_config: AppConfig, sessionManager: SessionManager) {
  return async (interaction: Interaction) => {
    // Check user whitelist before any interaction (modals, selects, buttons all reach Claude or settings)
    if (!isAllowedUser(getConfig(), interaction.user.id)) {
      if (interaction.isRepliable()) {
        await interaction.reply({ content: "*You are not authorized to use this bot.*", ephemeral: true }).catch(() => {});
      }
      return;
    }

    // Handle modal submissions
    if (interaction.isModalSubmit()) {
      const customId = interaction.customId;

      // Handle settings modals
      if (customId === "settings:add_project_modal") {
        await handleAddProjectModal(interaction);
        return;
      }

      // Handle question modals
      if (customId.startsWith("question_modal:")) {
        const parts = customId.split(":");
        const toolUseId = parts[1];
        const questionIndex = parseInt(parts[2], 10);
        const customAnswer = interaction.fields.getTextInputValue("custom_answer");

        const channel = interaction.channel;
        if (!channel || (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread)) {
          return;
        }

        const handled = await sessionManager.handleQuestionResponse(channel.id, toolUseId, questionIndex, customAnswer, channel);

        if (handled) {
          // Update the original message
          if (interaction.message) {
            await interaction.message.edit({
              content: `${interaction.message.content}\n\n*Selected: ${customAnswer}*`,
              components: [],
            });
          }
          await interaction.deferUpdate();
        } else {
          await interaction.reply({
            content: "*This question has expired or was already answered.*",
            ephemeral: true,
          });
        }
      }
      return;
    }

    // Handle select menu interactions
    if (interaction.isStringSelectMenu()) {
      const customId = interaction.customId;

      // Handle mode select
      if (customId === "mode_select") {
        const channel = interaction.channel;
        if (!channel || (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread)) {
          return;
        }

        const mode = interaction.values[0] as SessionMode;
        await interaction.deferUpdate();
        await sessionManager.setMode(channel.id, mode, channel);
        return;
      }

      // Handle model select
      if (customId === "model_select") {
        const channel = interaction.channel;
        if (!channel || (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread)) {
          return;
        }

        const modelChoice = interaction.values[0] as ModelChoice;
        const modelId = getModelId(modelChoice);
        const modelName = getModelLabel(modelChoice);
        await interaction.deferUpdate();
        await sessionManager.setModel(channel.id, modelId, modelName, channel);
        return;
      }

      // Handle effort select
      if (customId === "effort_select") {
        const channel = interaction.channel;
        if (!channel || (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread)) {
          return;
        }

        const value = interaction.values[0];
        if (!isEffortChoice(value)) return;
        await interaction.deferUpdate();
        await sessionManager.setEffort(channel.id, value === "default" ? undefined : value, getEffortLabel(value), channel);
        return;
      }

      if (customId.startsWith("question_select:")) {
        const parts = customId.split(":");
        const toolUseId = parts[1];
        const questionIndex = parseInt(parts[2], 10);

        const channel = interaction.channel;
        if (!channel || (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread)) {
          return;
        }

        // Check if "other" was selected
        if (interaction.values.includes("other")) {
          // Show modal for custom input
          const modal = createCustomInputModal(toolUseId, questionIndex);
          await interaction.showModal(modal);
          return;
        }

        // Get selected option labels from session
        const selectedValues = interaction.values;
        const handled = await sessionManager.handleQuestionSelectResponse(channel.id, toolUseId, questionIndex, selectedValues, channel);

        if (handled) {
          // Get the selected labels for display
          const session = sessionManager.getSession(channel.id);
          const questions = session?.pendingPermission?.questions;
          const selectedLabels = selectedValues.map((v) => {
            const idx = parseInt(v, 10);
            if (isNaN(idx)) return v;
            return questions?.[questionIndex]?.options?.[idx]?.label ?? v;
          });
          await interaction.update({
            content: `${interaction.message.content}\n\n*Selected: ${selectedLabels.join(", ")}*`,
            components: [],
          });
        } else {
          await interaction.reply({
            content: "*This question has expired or was already answered.*",
            ephemeral: true,
          });
        }
      }
      return;
    }

    if (!interaction.isButton()) return;

    const customId = interaction.customId;

    // Handle settings buttons
    if (customId.startsWith("settings:")) {
      await handleSettingsButton(interaction);
      return;
    }

    // Get fresh config for hot-reload support
    const config = getConfig();


    // Handle new session button (in parent channel, not thread)
    if (customId === "new_session") {
      const parentChannel = interaction.channel;
      if (!parentChannel || parentChannel.type !== ChannelType.GuildText) {
        await interaction.reply({
          content: "*This button can only be used in a text channel.*",
          ephemeral: true,
        });
        return;
      }

      // Check if this channel is mapped to a project
      const projectPath = config.channel_project_map[parentChannel.id];
      if (!projectPath) {
        await interaction.reply({
          content: "*This channel is not configured for Claude sessions.*",
          ephemeral: true,
        });
        return;
      }

      // Defer update to acknowledge the interaction without sending a message
      await interaction.deferUpdate();

      // Create a new thread
      const timestamp = new Date().toLocaleString("ko-KR", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      const threadName = `Session ${timestamp}`;

      const thread = await parentChannel.threads.create({
        name: threadName,
        autoArchiveDuration: 60,
      });

      // Delete the old button message and send a new one at the bottom
      try {
        await interaction.message?.delete();
      } catch {
        // Message might already be deleted
      }

      const sessionCount = sessionManager.getSessionCountByChannel(parentChannel.id);
      await parentChannel.send({
        content: "**Claude Code Session**",
        components: [createSessionButtons(sessionCount)],
      });

      // Send initial message in thread with mode and model select
      const { createModelSelect } = await import("../components/modelSelect.js");
      await thread.send({
        content: "*Session ready. Send a message to start.*",
        components: [createModeSelect("action"), createModelSelect("opus"), createEffortSelect("default")],
      });

      return;
    }

    // Handle close all sessions button
    if (customId === "close_all_sessions") {
      const parentChannel = interaction.channel;
      if (!parentChannel || parentChannel.type !== ChannelType.GuildText) {
        await interaction.reply({
          content: "*This button can only be used in a text channel.*",
          ephemeral: true,
        });
        return;
      }

      // Check if there are any sessions to close
      const sessionCount = sessionManager.getSessionCountByChannel(parentChannel.id);
      if (sessionCount === 0) {
        await interaction.reply({
          content: "*No active sessions to close.*",
          ephemeral: true,
        });
        return;
      }

      await interaction.deferUpdate();

      // Close all sessions for this channel
      const closedCount = await sessionManager.closeAllSessionsByChannel(parentChannel.id);

      // Delete the old button message and send a new one
      try {
        await interaction.message?.delete();
      } catch {
        // Message might already be deleted
      }

      const newSessionCount = sessionManager.getSessionCountByChannel(parentChannel.id);
      await parentChannel.send({
        content: `**Claude Code Session**\n\n*Closed ${closedCount} session(s).*`,
        components: [createSessionButtons(newSessionCount)],
      });

      return;
    }

    // Other button handlers require thread context
    const channel = interaction.channel;
    if (!channel || (channel.type !== ChannelType.PublicThread && channel.type !== ChannelType.PrivateThread)) {
      return;
    }

    // 음성으로 맡긴 작업이 올린 승인 요청
    if (customId.startsWith("guard:")) {
      const [, action, id, mark = ""] = customId.split(":");
      const result = sessionManager.workerGuard?.decide(id, action === "allow", mark) ?? null;
      if (!result) {
        await interaction.reply({ content: "*이미 처리됐거나 닫힌 승인 요청입니다.*", ephemeral: true });
        await interaction.message.edit({ components: [] }).catch(() => {});
        return;
      }
      await interaction.update({ content: `${interaction.message.content}\n${result}`.slice(0, 2000), components: [], allowedMentions: { parse: [] } });
      return;
    }

    if (customId === "end_session") {
      // Use deferUpdate instead of deferReply to avoid "thinking..." message
      // that can't be deleted after thread is archived
      await interaction.deferUpdate();
      await sessionManager.endSession(channel.id, channel);
      return;
    }

    if (customId === "compact_session") {
      // 압축은 수십 초 걸릴 수 있어 먼저 응답을 미뤄 둔다
      await interaction.deferReply({ ephemeral: true });
      const result = await sessionManager.compactSession(channel.id, channel);
      await interaction.editReply({ content: result }).catch(() => {});
      return;
    }

    // Handle mode buttons
    if (customId.startsWith("mode_")) {
      const mode = customId.replace("mode_", "") as SessionMode;
      await interaction.deferUpdate();
      await sessionManager.setMode(channel.id, mode, channel);
      return;
    }

    // Handle question option buttons
    if (customId.startsWith("question:")) {
      const parts = customId.split(":");
      const toolUseId = parts[1];
      const questionIndex = parseInt(parts[2], 10);
      const optionValue = parts[3];

      // Check if "other" was selected - show modal for custom input
      if (optionValue === "other") {
        const modal = createCustomInputModal(toolUseId, questionIndex);
        await interaction.showModal(modal);
        return;
      }

      const optionIndex = parseInt(optionValue, 10);

      // Get the label before handling (since session state may change)
      const session = sessionManager.getSession(channel.id);
      const questions = session?.pendingPermission?.questions;
      const selectedLabel = questions?.[questionIndex]?.options?.[optionIndex]?.label ?? `Option ${optionIndex + 1}`;

      const handled = await sessionManager.handleQuestionResponse(channel.id, toolUseId, questionIndex, optionIndex, channel);

      if (handled) {
        await interaction.update({
          content: `${interaction.message.content}\n\n*Selected: ${selectedLabel}*`,
          components: [],
        });
      } else {
        await interaction.reply({
          content: "*This question has expired or was already answered.*",
          ephemeral: true,
        });
      }
      return;
    }

    // Handle question cancel button
    if (customId.startsWith("question_cancel:")) {
      const toolUseId = customId.split(":")[1];
      const handled = sessionManager.handleQuestionCancel(channel.id, toolUseId);

      if (handled) {
        await interaction.update({
          content: `${interaction.message.content}\n\n*Cancelled*`,
          components: [],
        });
      } else {
        await interaction.reply({
          content: "*This question has expired or was already handled.*",
          ephemeral: true,
        });
      }
      return;
    }

    // Handle permission buttons
    if (customId.startsWith("permission:")) {
      const parts = customId.split(":");
      const action = parts[1] as "allow" | "allow_always" | "deny";
      const toolUseId = parts[2];

      const handled = sessionManager.handlePermissionResponse(channel.id, toolUseId, action);

      if (handled) {
        const actionText =
          action === "allow"
            ? "Allowed"
            : action === "allow_always"
              ? "Always allowed"
              : "Denied";
        await interaction.update({
          content: `${interaction.message.content}\n\n*${actionText}*`,
          components: [],
        });
      } else {
        await interaction.reply({
          content: "*This permission request has expired or was already handled.*",
          ephemeral: true,
        });
      }
    }
  };
}

function createCustomInputModal(toolUseId: string, questionIndex: number): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`question_modal:${toolUseId}:${questionIndex}`)
    .setTitle("Custom Answer");

  const textInput = new TextInputBuilder()
    .setCustomId("custom_answer")
    .setLabel("Enter your answer")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMaxLength(1000);

  const actionRow = new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(textInput);
  modal.addComponents(actionRow);

  return modal;
}

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

/** showCompact: 대화가 충분히 커졌을 때만 「대화 압축」 버튼을 함께 보여준다 */
export function createEndSessionButton(showCompact = false) {
  const row = new ActionRowBuilder<ButtonBuilder>();

  if (showCompact) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId("compact_session")
        .setLabel("대화 압축")
        .setStyle(ButtonStyle.Secondary),
    );
  }

  row.addComponents(
    new ButtonBuilder()
      .setCustomId("end_session")
      .setLabel("End Session")
      .setStyle(ButtonStyle.Danger),
  );

  return row;
}

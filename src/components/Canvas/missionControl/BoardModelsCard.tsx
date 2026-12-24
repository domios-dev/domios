import { useId, useState } from "react";
import { t } from "../../../i18n";
import { AnimatedNumber } from "./AnimatedNumber";
import { BoardPanel, BoardPanelSection, ShowAll } from "./BoardPanel";
import { formatCompact } from "../../../lib/formatCompact";
import { useAgentDescriptors } from "../../../lib/useAgentDescriptor";
import {
  formatSharePct,
  MODELS_PREVIEW,
  modelSpendRows,
  SPEND_SCOPE_CAPTION,
  spendReading,
} from "./missionControlBoardModel";
import type { MissionControlSpend } from "./missionControlState";
import { TEAM_SCOPE_CAPTION, teamModelRows, teamSpendNote, type TeamSpend } from "./teamSpend";

const NO_MACHINE_SPEND: MissionControlSpend = {
  scope: "machine", state: "not_recording", not_recording_reason: "not_read",
  enable_setting: null, measured_tokens: 0, turns: 0, providers: [],
};

/** Models ranked by new input, the spend that costs; the long tail waits behind Show all. */
export function ModelsCard({ spend = NO_MACHINE_SPEND, teamSpend = null }: { spend?: MissionControlSpend; teamSpend?: TeamSpend | null }) {
  const catalogue = useAgentDescriptors();
  const rows = teamSpend ? teamModelRows(teamSpend, catalogue) : modelSpendRows(spend, catalogue);
  const [showAll, setShowAll] = useState(false);
  const tableId = useId();
  const visible = showAll ? rows : rows.slice(0, MODELS_PREVIEW);
  return (
    <BoardPanel testId="mc-board-models" title={t("Models")} meta={t(teamSpend ? TEAM_SCOPE_CAPTION : SPEND_SCOPE_CAPTION)}>
      <BoardPanelSection>
        {teamSpend?.usage_providers?.filter((provider) => provider.state === "no_usage_reported").map((provider) => (
          <p key={provider.provider} className="mc-board-note">{t("{provider}: no usage reported", { provider: provider.provider })}</p>
        ))}
        {rows.length === 0 ? (
          <p data-testid="mc-board-models-empty" className="mc-board-note">
            {teamSpend ? teamSpendNote(teamSpend) ?? t("no data") : spendReading(spend).note ?? t("no data")}
          </p>
        ) : (
          <>
            <table id={tableId} className="mc-board-models-table">
              <thead>
                <tr>
                  <th scope="col" className="mc-board-models-name">
                    model
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    new input
                  </th>
                  <th scope="col" className="mc-board-models-num">
                    share
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr
                    key={row.key}
                    data-testid="mc-board-spend-model"
                    data-model-key={row.key}
                    data-unassigned={row.unassigned ? "true" : "false"}
                    className="mc-board-models-row"
                  >
                    <th scope="row" className="mc-board-models-name">
                      <span className="mc-board-model-label">
                        <span aria-hidden="true" className="mc-board-swatch" data-tone={row.tone} />
                        <span>{row.label}</span>
                      </span>
                    </th>
                    <td className="mc-board-models-num">
                      <AnimatedNumber value={row.newInput} format={formatCompact} />
                    </td>
                    <td className="mc-board-models-num">{formatSharePct(row.sharePct)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ShowAll
              total={rows.length}
              limit={MODELS_PREVIEW}
              open={showAll}
              controls={tableId}
              testId="mc-board-models-more"
              onToggle={() => setShowAll((value) => !value)}
            />
          </>
        )}
      </BoardPanelSection>
    </BoardPanel>
  );
}

// A small "more" menu with a Report action, for a channel, a past broadcast or a clip (#265, #259). Signed-out
// viewers are asked to sign in. The form takes one of a short list of reasons and an optional
// note; the confirmation thanks the viewer and says nothing about what happens to the report.
import { type FormEvent, useId, useState } from "react";
import { signedIn } from "../../clips.ts";
import "../../styles/report.css";
import { MAX_NOTE, REPORT_REASONS, type ReportTarget, sendReport } from "../../reports.ts";

type Step = "closed" | "menu" | "sign-in" | "form" | "sent";

interface Props {
  target: ReportTarget;
  /** What the form says is being reported, such as "alice" or "the broadcast of 1 Jan". */
  subject: string;
}

export function ReportMenu({ target, subject }: Props) {
  const [step, setStep] = useState<Step>("closed");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();

  const close = () => {
    setStep("closed");
    setReason("");
    setNote("");
    setError("");
  };

  const begin = async () => {
    setStep((await signedIn()) ? "form" : "sign-in");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await sendReport(target, reason, note);
      setStep("sent");
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="report-menu">
      <button
        type="button"
        className="btn report-more"
        aria-label={`More about ${subject}`}
        aria-haspopup="menu"
        aria-expanded={step === "menu"}
        onClick={() => setStep(step === "closed" ? "menu" : "closed")}
      >
        ⋯
      </button>
      {step === "menu" && (
        <div role="menu" className="report-pop">
          <button type="button" role="menuitem" onClick={() => void begin()}>
            Report
          </button>
        </div>
      )}
      {step === "sign-in" && (
        <div role="dialog" aria-label="Report" className="report-pop">
          <p>
            <a href="/account.html">Sign in</a> to report {subject}.
          </p>
          <button type="button" onClick={close}>
            Close
          </button>
        </div>
      )}
      {step === "form" && (
        <form
          role="dialog"
          aria-label={`Report ${subject}`}
          className="report-pop"
          onSubmit={(event) => void submit(event)}
        >
          <p>Report {subject}</p>
          <label htmlFor={`${id}-reason`}>Reason</label>
          <select
            id={`${id}-reason`}
            required
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          >
            <option value="" disabled>
              Choose a reason
            </option>
            {REPORT_REASONS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <label htmlFor={`${id}-note`}>Note (optional)</label>
          <textarea
            id={`${id}-note`}
            maxLength={MAX_NOTE}
            rows={3}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          {error && <p role="alert">{error}</p>}
          <div className="report-buttons">
            <button type="submit" className="btn fill" disabled={busy || !reason}>
              Send report
            </button>
            <button type="button" className="btn" onClick={close}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {step === "sent" && (
        <div role="dialog" aria-label="Report" className="report-pop">
          <p role="status">Thanks for letting us know.</p>
          <button type="button" onClick={close}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}

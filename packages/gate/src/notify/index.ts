// M12: notifications (docs/modules/M12-notify.md).
export {
  collect,
  type DeliverDeps,
  deliverDue,
  deliveryLog,
  envelope,
  type Mailer,
  smtpMailer,
  type Target,
} from "./outbox.ts";
export { backoffSeconds, ENVELOPE_VERSION, reminderDue, sign, verifySignature } from "./sign.ts";

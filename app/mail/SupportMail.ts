import { Mailable } from "@tylix/mail";
import { contextRows, supportText, topicLabel, type SupportContext, type SupportInput } from "../services/Support.js";

/**
 * A support request from the /support page, sent to the support address.
 * Reply-To is the person who wrote it, so answering the email reaches them.
 */
export class SupportRequestMail extends Mailable {
    constructor(private input: SupportInput, private ctx: SupportContext) {
        super();
    }

    build() {
        const { input, ctx } = this;
        return {
            subject: `[${ctx.reference}] ${topicLabel(input.topic)}: ${input.subject}`,
            replyTo: { name: ctx.sender.name, address: ctx.sender.email },
            view: "support-request",
            data: {
                reference: ctx.reference,
                topic: topicLabel(input.topic),
                subject: input.subject,
                message: input.message,
                rows: contextRows(ctx),
            },
            text: supportText(input, ctx),
        };
    }
}

/** The copy the person gets: we have it, here is the reference and what you wrote. */
export class SupportReceiptMail extends Mailable {
    constructor(private input: SupportInput, private ctx: SupportContext, private appUrl: string) {
        super();
    }

    build() {
        const { input, ctx } = this;
        const base = this.appUrl.replace(/\/$/, "");
        return {
            subject: `We got your message (${ctx.reference})`,
            view: "support-receipt",
            data: {
                name: ctx.sender.name || "there",
                reference: ctx.reference,
                topic: topicLabel(input.topic),
                subject: input.subject,
                message: input.message,
                supportUrl: `${base}/support`,
            },
            text: `Hi ${ctx.sender.name || "there"},\n\nThanks for writing to Tylix Flux support. We got your message and will answer by email. To add something, reply to this email and keep the reference ${ctx.reference} in the subject.\n\n${topicLabel(input.topic)}: ${input.subject}\n\n${input.message}\n`,
        };
    }
}

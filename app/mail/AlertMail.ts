import { Mailable } from '@tylix/mail';

export interface AlertMailDetails {
    name: string;
    team: string;
    title: string;
    message: string;
    url: string;
    settingsUrl: string;
}

/** An alert (services/Alerts.ts), sent to a team's owner and admins. */
export class AlertMail extends Mailable {
    constructor(private details: AlertMailDetails) {
        super();
    }

    build() {
        return {
            subject: this.details.title.replace(/[\r\n]+/g, ' '),
            view: 'alert',
            data: { ...this.details, name: this.details.name || 'there' },
        };
    }
}

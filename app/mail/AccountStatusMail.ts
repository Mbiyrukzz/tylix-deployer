import { Mailable } from '@tylix/mail';

/**
 * The emails sent when an account is deactivated, scheduled for deletion,
 * reactivated or deleted. They double as a security notice: if the person
 * didn't do it, the email is how they find out.
 */
export type AccountStatusKind = 'deactivated' | 'deletion_scheduled' | 'reactivated' | 'deletion_cancelled' | 'deleted';

export interface AccountStatusDetails {
    name: string;
    appUrl: string;
    /** Deletion date as words ("18 December 2026"), for deletion_scheduled. */
    deletionDate?: string;
}

interface Copy {
    subject: string;
    eyebrow: string;
    heading: string;
    body: string;
    button: string;
    path: string;
    note: string;
}

function copyFor(kind: AccountStatusKind, d: AccountStatusDetails): Copy {
    switch (kind) {
        case 'deactivated':
            return {
                subject: 'Your Tylix Flux account is deactivated',
                eyebrow: 'Account deactivated',
                heading: 'Your account is deactivated',
                body: 'You were signed out on every device. Your servers, sites and settings are kept exactly as they were. Sign in any time to reactivate your account.',
                button: 'Sign in to reactivate',
                path: '/login',
                note: "Didn't do this? Sign in now to reactivate your account, then change your password.",
            };
        case 'deletion_scheduled':
            return {
                subject: 'Your Tylix Flux account will be deleted',
                eyebrow: 'Deletion scheduled',
                heading: 'Your account will be deleted',
                body: `Your account is deactivated and will be permanently deleted on ${d.deletionDate ?? 'the scheduled date'}. Until then you can change your mind: signing in cancels the deletion.`,
                button: 'Sign in to cancel the deletion',
                path: '/login',
                note: "Didn't ask for this? Sign in now to cancel the deletion, then change your password.",
            };
        case 'reactivated':
            return {
                subject: 'Your Tylix Flux account is active again',
                eyebrow: 'Welcome back',
                heading: 'Your account is active again',
                body: 'Someone signed in to your deactivated account, so it was reactivated. If that was you, there is nothing else to do.',
                button: 'Review your security settings',
                path: '/settings/password',
                note: "Wasn't you? Change your password and turn on two-factor sign-in right away.",
            };
        case 'deletion_cancelled':
            return {
                subject: 'Your Tylix Flux account will not be deleted',
                eyebrow: 'Deletion cancelled',
                heading: 'Your account will not be deleted',
                body: 'Someone signed in to your account while it was waiting to be deleted, so the deletion was cancelled and the account is active again.',
                button: 'Review your security settings',
                path: '/settings/password',
                note: "Wasn't you? Change your password and turn on two-factor sign-in right away.",
            };
        case 'deleted':
            return {
                subject: 'Your Tylix Flux account was deleted',
                eyebrow: 'Account deleted',
                heading: 'Your account was deleted',
                body: 'Your account, your personal teams and everything in them have been erased from Tylix Flux. Servers you created at your cloud providers keep running there: delete them in your provider account if you no longer need them.',
                button: 'Visit Tylix Flux',
                path: '/',
                note: 'Thanks for having used Tylix Flux. You are welcome back any time.',
            };
    }
}

export class AccountStatusMail extends Mailable {
    constructor(private kind: AccountStatusKind, private details: AccountStatusDetails) {
        super();
    }

    build() {
        const copy = copyFor(this.kind, this.details);
        const base = this.details.appUrl.replace(/\/$/, '');
        return {
            subject: copy.subject,
            view: 'account-status',
            data: {
                name: this.details.name || 'there',
                eyebrow: copy.eyebrow,
                heading: copy.heading,
                body: copy.body,
                buttonLabel: copy.button,
                buttonUrl: `${base}${copy.path}`,
                note: copy.note,
            },
        };
    }
}

import { SessionEventsService } from './session-events.service.js';

describe('SessionEventsService', () => {
    it('closes the streams of a session that has ended, and only those', () => {
        const events = new SessionEventsService();
        const seen: string[] = [];
        let ended = false;
        let otherEnded = false;
        events.forSession('a').subscribe({
            next: (e) => seen.push(e.status),
            complete: () => (ended = true),
        });
        events.forSession('b').subscribe({
            complete: () => (otherEnded = true),
        });

        events.emit({ sessionId: 'a', status: 'encoding' });
        events.end('a');
        events.emit({ sessionId: 'a', status: 'encoding' });

        expect(seen).toEqual(['encoding']);
        expect(ended).toBe(true);
        expect(otherEnded).toBe(false);
    });
});

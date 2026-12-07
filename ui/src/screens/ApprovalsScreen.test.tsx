import { http, HttpResponse } from 'msw';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { server } from '../mocks/server';

describe('ApprovalsScreen — four-eyes enforcement and version diff viewer', () => {
  it('blocks self-approval when author === currentUser and allows approving peer-authored versions', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="approvals" initialRole="Approver" />);

    // Policy authored by morgan.approver (same as active Approver persona) -> blocked by four-eyes!
    const selfAuthoredCard = await screen.findByRole('article', {
      name: /approval review for Claims Sandbox Subset version 2/i,
    });
    expect(within(selfAuthoredCard).getByTestId('four-eyes-guard-pv-claims-2')).toHaveTextContent(
      /four-eyes violation: author \(morgan\.approver\) cannot approve their own policy version/i,
    );
    expect(
      within(selfAuthoredCard).getByRole('button', { name: /approve policy v2/i }),
    ).toBeDisabled();
    expect(
      within(selfAuthoredCard).getByRole('button', { name: /reject policy v2/i }),
    ).toBeDisabled();

    // Policy authored by alex.steward -> eligible for morgan.approver!
    const peerCard = screen.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    expect(within(peerCard).getByTestId('four-eyes-ok-pv-lowerenv-3')).toHaveTextContent(
      /four-eyes eligible/i,
    );

    // Version diff shows Added, Removed, Changed entries
    expect(within(peerCard).getByText('Added')).toBeInTheDocument();
    expect(within(peerCard).getByText('Removed')).toBeInTheDocument();
    expect(within(peerCard).getByText('Changed')).toBeInTheDocument();

    // Record approval with comment
    await user.type(
      within(peerCard).getByLabelText(/approval \/ rejection comment/i),
      'Verified FF3-1 tokenization and FeatureKeys exclusion predicate.',
    );
    await user.click(within(peerCard).getByRole('button', { name: /approve policy v3/i }));

    expect(await within(peerCard).findByText('Approved')).toBeInTheDocument();
    expect(
      within(peerCard).getByText(
        /verified ff3-1 tokenization and featurekeys exclusion predicate/i,
      ),
    ).toBeInTheDocument();
  });

  it('requires a review comment, supports rejecting a peer-authored policy, and displays server errors', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="approvals" initialRole="Approver" />);

    const peerCard = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    // Submitting without a comment triggers client validation feedback
    await user.click(within(peerCard).getByRole('button', { name: /reject policy v3/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      /a review comment is required before recording an approval decision/i,
    );

    // Server error during decision surfaces in alert banner
    server.use(
      http.post(
        '/api/v1/policies/:policyId/versions/:versionId/decisions',
        () =>
          HttpResponse.json(
            {
              code: 'FOUR_EYES_VIOLATION',
              message: 'Server four-eyes check failed.',
            },
            { status: 403 },
          ),
        { once: true },
      ),
    );

    const commentBox = within(peerCard).getByLabelText(/approval \/ rejection comment/i);
    await user.type(commentBox, 'Needs tighter postal_zip generalization');
    await user.click(within(peerCard).getByRole('button', { name: /reject policy v3/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/server four-eyes check failed/i);

    // Second attempt succeeds with the default MSW handler and records rejection
    await user.click(within(peerCard).getByRole('button', { name: /reject policy v3/i }));
    expect(await within(peerCard).findByText('Draft')).toBeInTheDocument();
    expect(within(peerCard).getByText('rejected')).toBeInTheDocument();
    expect(
      within(peerCard).getByText(/needs tighter postal_zip generalization/i),
    ).toBeInTheDocument();
  });

  it('disables approval controls for non-Approver roles', async () => {
    render(<App initialScreen="approvals" initialRole="DataSteward" />);

    const peerCard = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    expect(within(peerCard).getByTestId('four-eyes-guard-pv-lowerenv-3')).toHaveTextContent(
      /requires approver role/i,
    );
    expect(within(peerCard).getByRole('button', { name: /approve policy v3/i })).toBeDisabled();
  });
});

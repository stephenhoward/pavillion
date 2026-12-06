import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { RouteRecordRaw } from 'vue-router';

import { mountComponent } from '@/client/test/lib/vue';

// Shared mock fns -- vi.hoisted ensures they're available before vi.mock runs
const {
  mockGetOptions,
  mockCreateCheckoutSession,
  mockGetCheckoutSessionStatus,
  mockGetAddToPlanOffer,
  mockAddCalendarToFundingPlan,
  mockLoadStripe,
} = vi.hoisted(() => ({
  mockGetOptions: vi.fn(),
  mockCreateCheckoutSession: vi.fn(),
  mockGetCheckoutSessionStatus: vi.fn(),
  mockGetAddToPlanOffer: vi.fn(),
  mockAddCalendarToFundingPlan: vi.fn(),
  mockLoadStripe: vi.fn(),
}));

vi.mock('@/client/service/funding', () => {
  const MockClass = vi.fn().mockImplementation(function () {
    return {
      getOptions: mockGetOptions,
      createCheckoutSession: mockCreateCheckoutSession,
      getCheckoutSessionStatus: mockGetCheckoutSessionStatus,
      getAddToPlanOffer: mockGetAddToPlanOffer,
      addCalendarToFundingPlan: mockAddCalendarToFundingPlan,
    };
  });
  MockClass.formatCurrency = (millicents: number, currency: string) => {
    const amount = millicents / 100000;
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
  };
  MockClass.displayToMillicents = (amount: number) => Math.round(amount * 100000);
  MockClass.millicentsToDisplay = (millicents: number) => millicents / 100000;
  return { default: MockClass };
});

vi.mock('@/client/service/stripe-loader', () => ({
  loadStripe: (...args: any[]) => mockLoadStripe(...args),
}));

// Import component after mocks are set up
import FundingForm from '@/client/components/account/FundingForm.vue';

const routes: RouteRecordRaw[] = [
  { path: '/', component: {}, name: 'home' },
  { path: '/settings/account/funding', component: {}, name: 'funding_plan' },
  { path: '/settings/calendar/:calendar/general', component: {}, name: 'calendar_general' },
  { path: '/settings/calendar/:calendar/widget', component: {}, name: 'calendar_widget' },
];

/**
 * Where the form mounts by default: a calendar leaf carrying junk query. Memory
 * history never writes window.location, so a return URL built from the live
 * href could not match the resolved calendar_general path asserted below.
 */
const LEAF_WITH_JUNK_QUERY = '/settings/calendar/town-hall/widget?tab=settings&foo=1';

function makeStripeOptions(overrides: Record<string, any> = {}) {
  return {
    enabled: true,
    providers: [
      { providerType: 'stripe', displayName: 'Credit Card', publishableKey: 'pk_test_abc123' },
    ],
    monthlyPrice: 1000000,
    yearlyPrice: 10000000,
    currency: 'USD',
    payWhatYouCan: false,
    payWhatYouCanYearlyDiscount: 0,
    ...overrides,
  };
}

function makePayPalOptions() {
  return {
    enabled: true,
    providers: [
      { providerType: 'paypal', displayName: 'PayPal' },
    ],
    monthlyPrice: 1000000,
    yearlyPrice: 10000000,
    currency: 'USD',
    payWhatYouCan: false,
    payWhatYouCanYearlyDiscount: 0,
  };
}

function makeNoProviderOptions(overrides: Record<string, any> = {}) {
  return {
    enabled: true,
    providers: [],
    monthlyPrice: 1000000,
    yearlyPrice: 10000000,
    currency: 'USD',
    payWhatYouCan: false,
    payWhatYouCanYearlyDiscount: 0,
    ...overrides,
  };
}

function makeMultiProviderOptions() {
  return {
    enabled: true,
    providers: [
      { providerType: 'stripe', displayName: 'Credit Card', publishableKey: 'pk_test_abc123' },
      { providerType: 'paypal', displayName: 'PayPal' },
    ],
    monthlyPrice: 1000000,
    yearlyPrice: 10000000,
    currency: 'USD',
    payWhatYouCan: false,
    payWhatYouCanYearlyDiscount: 0,
  };
}

/**
 * Creates a mock Stripe instance that captures the onComplete callback
 * passed to initEmbeddedCheckout, allowing tests to trigger it manually.
 */
function makeMockStripeWithCallbackCapture() {
  let capturedOnComplete: (() => void) | null = null;
  const mockCheckout = { mount: vi.fn(), destroy: vi.fn() };
  const mockStripeInstance = {
    initEmbeddedCheckout: vi.fn().mockImplementation((opts: any) => {
      capturedOnComplete = opts.onComplete || null;
      return Promise.resolve(mockCheckout);
    }),
  };

  return {
    mockCheckout,
    mockStripeInstance,
    triggerOnComplete: () => {
      if (capturedOnComplete) {
        capturedOnComplete();
      }
    },
  };
}

const mountFundingForm = async (
  props: Record<string, any> = {},
  startPath: string = LEAF_WITH_JUNK_QUERY,
  attachTo?: Element,
) => {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes,
  });

  await router.push(startPath);
  await router.isReady();

  const wrapper = mountComponent(FundingForm, router, { props, attachTo });

  // Wait for loadOptions to complete
  await flushPromises();

  return wrapper;
};

describe('FundingForm', () => {
  let currentWrapper: any = null;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (currentWrapper) {
      currentWrapper.unmount();
      currentWrapper = null;
    }
  });

  describe('Configure state', () => {
    it('renders loading state initially', async () => {
      mockGetOptions.mockReturnValue(new Promise(() => {}));

      const router = createRouter({
        history: createMemoryHistory(),
        routes,
      });
      await router.push('/');
      await router.isReady();

      const wrapper = mountComponent(FundingForm, router, {});
      currentWrapper = wrapper;

      expect(wrapper.find('.loading').exists()).toBe(true);
    });

    it('renders billing cycle options after loading (non-PWYC)', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.loading').exists()).toBe(false);
      expect(wrapper.findAll('.cycle-option')).toHaveLength(2);
    });

    it('hides provider selection when only available provider is stripe (paypal filtered)', async () => {
      mockGetOptions.mockResolvedValue(makeMultiProviderOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.provider-options').exists()).toBe(false);
    });

    it('hides provider selection when single provider', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.provider-options').exists()).toBe(false);
    });

    it('shows PWYC monthly amount input when payWhatYouCan is true', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions({ payWhatYouCan: true }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('#pwyc-monthly-amount').exists()).toBe(true);
    });

    it('hides PWYC monthly amount input when payWhatYouCan is false', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('#pwyc-monthly-amount').exists()).toBe(false);
    });

    it('renders confirm button', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      const button = wrapper.find('button.btn--primary');
      expect(button.exists()).toBe(true);
    });

    it('shows error when loading options fails', async () => {
      mockGetOptions.mockRejectedValue(new Error('Network error'));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.error-message').exists()).toBe(true);
    });
  });

  describe('No available providers', () => {
    it('explains that the instance is not accepting contributions', async () => {
      mockGetOptions.mockResolvedValue(makeNoProviderOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      const message = wrapper.find('.no-providers-message');
      expect(message.exists()).toBe(true);
      expect(message.text()).toContain('not currently accepting contributions');
    });

    it('renders no provider picker rather than an empty one', async () => {
      mockGetOptions.mockResolvedValue(makeNoProviderOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.provider-options').exists()).toBe(false);
      expect(wrapper.find('.form-label').exists()).toBe(false);
    });

    it('hides the contribution controls', async () => {
      mockGetOptions.mockResolvedValue(makeNoProviderOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.findAll('.cycle-option')).toHaveLength(0);
      expect(wrapper.find('#pwyc-monthly-amount').exists()).toBe(false);
      expect(wrapper.find('.yearly-opt-in').exists()).toBe(false);
    });

    it('hides the contribution controls in PWYC mode too', async () => {
      mockGetOptions.mockResolvedValue(makeNoProviderOptions({ payWhatYouCan: true }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.no-providers-message').exists()).toBe(true);
      expect(wrapper.find('#pwyc-monthly-amount').exists()).toBe(false);
      expect(wrapper.find('.yearly-opt-in').exists()).toBe(false);
    });

    it('cannot reach the select-a-payment-method error because no submit is offered', async () => {
      mockGetOptions.mockResolvedValue(makeNoProviderOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('button.btn--primary').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('Please select a payment method');
    });

    it('does not start a checkout session', async () => {
      mockGetOptions.mockResolvedValue(makeNoProviderOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(mockCreateCheckoutSession).not.toHaveBeenCalled();
    });
  });

  describe('PWYC mode', () => {
    it('prefills monthly amount from admin suggested price', async () => {
      // monthlyPrice = 1000000 millicents = $10.00
      mockGetOptions.mockResolvedValue(makeStripeOptions({ payWhatYouCan: true }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      const input = wrapper.find('#pwyc-monthly-amount');
      expect((input.element as HTMLInputElement).value).toBe('10');
    });

    it('hides billing cycle radios in PWYC mode', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions({ payWhatYouCan: true }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.findAll('.cycle-option')).toHaveLength(0);
    });

    it('shows yearly opt-in checkbox', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions({
        payWhatYouCan: true,
        payWhatYouCanYearlyDiscount: 15,
      }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.yearly-opt-in').exists()).toBe(true);
      expect(wrapper.find('.yearly-opt-in input[type="checkbox"]').exists()).toBe(true);
    });

    it('displays computed discounted yearly amount on checkbox label', async () => {
      // monthlyPrice = 1000000 millicents = $10.00
      // yearly = 10 * 12 * (1 - 15/100) = 10 * 12 * 0.85 = $102.00
      mockGetOptions.mockResolvedValue(makeStripeOptions({
        payWhatYouCan: true,
        payWhatYouCanYearlyDiscount: 15,
      }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      const label = wrapper.find('.yearly-opt-in span');
      expect(label.text()).toContain('$102.00');
    });

    it('computes yearly as monthly x 12 when discount is 0%', async () => {
      // monthlyPrice = 1000000 millicents = $10.00
      // yearly = 10 * 12 * (1 - 0/100) = $120.00
      mockGetOptions.mockResolvedValue(makeStripeOptions({
        payWhatYouCan: true,
        payWhatYouCanYearlyDiscount: 0,
      }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      const label = wrapper.find('.yearly-opt-in span');
      expect(label.text()).toContain('$120.00');
    });

    it('shows discount note when discount > 0', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions({
        payWhatYouCan: true,
        payWhatYouCanYearlyDiscount: 15,
      }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.yearly-discount-note').exists()).toBe(true);
    });

    it('hides discount note when discount is 0', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions({
        payWhatYouCan: true,
        payWhatYouCanYearlyDiscount: 0,
      }));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.yearly-discount-note').exists()).toBe(false);
    });

    it('sends monthly billingCycle and monthly amount when yearly is unchecked', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions({ payWhatYouCan: true }));

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          billingCycle: 'monthly',
          amount: 1000000, // $10.00 in millicents
        }),
      );
    });

    it('sends yearly billingCycle and discounted yearly amount when yearly is checked', async () => {
      // monthlyPrice = 1000000 = $10.00, discount = 15%
      // yearly = 10 * 12 * 0.85 = $102.00 = 10200000 millicents
      mockGetOptions.mockResolvedValue(makeStripeOptions({
        payWhatYouCan: true,
        payWhatYouCanYearlyDiscount: 15,
      }));

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      // Check the yearly opt-in checkbox
      const checkbox = wrapper.find('.yearly-opt-in input[type="checkbox"]');
      await checkbox.setValue(true);
      await flushPromises();

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          billingCycle: 'yearly',
          amount: 10200000, // $102.00 in millicents
        }),
      );
    });

    it('prefills from initialAmount prop instead of suggested price when provided', async () => {
      // initialAmount = 2000000 millicents = $20.00
      mockGetOptions.mockResolvedValue(makeStripeOptions({ payWhatYouCan: true }));

      const wrapper = await mountFundingForm({ initialAmount: 2000000 });
      currentWrapper = wrapper;

      const input = wrapper.find('#pwyc-monthly-amount');
      expect((input.element as HTMLInputElement).value).toBe('20');
    });
  });

  describe('Non-PWYC mode', () => {
    it('renders billing cycle radios with fixed prices', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.findAll('.cycle-option')).toHaveLength(2);
      expect(wrapper.find('#pwyc-monthly-amount').exists()).toBe(false);
      expect(wrapper.find('.yearly-opt-in').exists()).toBe(false);
    });
  });

  describe('Stripe embedded checkout flow', () => {
    it('creates checkout session when submit clicked with Stripe provider', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          billingCycle: 'monthly',
          returnUrl: expect.any(String),
        }),
      );
    });

    it('returns to the calendar General leaf with no inherited query', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm({ calendarId: 'cal-123' });
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      const { returnUrl } = mockCreateCheckoutSession.mock.calls[0][0];
      expect(returnUrl).toBe(`${window.location.origin}/settings/calendar/town-hall/general`);
    });

    it('returns to the funding plan leaf when the route names no calendar', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm({}, '/?foo=1');
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      const { returnUrl } = mockCreateCheckoutSession.mock.calls[0][0];
      expect(returnUrl).toBe(`${window.location.origin}/settings/account/funding`);
    });

    it('passes onComplete callback to initEmbeddedCheckout', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(mockStripeInstance.initEmbeddedCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          clientSecret: 'cs_test_secret',
          onComplete: expect.any(Function),
        }),
      );
    });

    it('passes calendarIds when calendarId prop is provided', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm({ calendarId: 'cal-123' });
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(mockCreateCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarIds: ['cal-123'],
        }),
      );
    });

    it('switches to checkout state after session creation', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(wrapper.find('.stripe-checkout-container').exists()).toBe(true);
    });

    it('shows error when Stripe fails to load', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      mockLoadStripe.mockRejectedValue(new Error('Failed to load Stripe.js'));

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(wrapper.find('.error-message').exists()).toBe(true);
    });

    it('explains that the account already holds a plan when the checkout is refused as a conflict', async () => {
      // One account, one plan: a plan that is still running — including one
      // winding down to a scheduled cancellation — refuses a second checkout.
      // Retrying cannot change that, so the generic "please try again" would
      // send the user round the same loop.
      mockGetOptions.mockResolvedValue(makeStripeOptions());
      mockCreateCheckoutSession.mockRejectedValue({
        response: { status: 409, data: { errorName: 'ActiveFundingPlanExistsError' } },
      });
      mockGetAddToPlanOffer.mockResolvedValue(null);

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      const error = wrapper.find('.error-message');
      expect(error.text()).toContain('already has a funding plan');
      expect(error.text()).not.toContain('Please try again');
      expect(mockLoadStripe).not.toHaveBeenCalled();
      expect(wrapper.find('.funding-add-to-plan').exists()).toBe(false);
    });

    describe('when a refused checkout finds a plan that can take the calendar', () => {
      const OFFER = { billingCycle: 'monthly', price: 1000000, currency: 'USD', payWhatYouCan: false };

      const refuseCheckout = async () => {
        mockGetOptions.mockResolvedValue(makeStripeOptions());
        mockCreateCheckoutSession.mockRejectedValue({
          response: { status: 409, data: { errorName: 'ActiveFundingPlanExistsError' } },
        });
        mockGetAddToPlanOffer.mockResolvedValue(OFFER);

        const wrapper = await mountFundingForm({ calendarId: 'cal-1' });
        currentWrapper = wrapper;

        await wrapper.find('button.btn--primary').trigger('click');
        await flushPromises();
        return wrapper;
      };

      it('replaces the form with the add offer and keeps the refusal message', async () => {
        const wrapper = await refuseCheckout();

        expect(wrapper.find('.error-message').text()).toContain('already has a funding plan');
        expect(wrapper.find('.funding-add-to-plan').text()).toContain('$10.00');
        expect(wrapper.find('input[type="radio"]').exists()).toBe(false);
      });

      it('adds the calendar and reports it the way a started plan is reported', async () => {
        mockAddCalendarToFundingPlan.mockResolvedValue(undefined);
        const wrapper = await refuseCheckout();

        await wrapper.find('.funding-add-to-plan button').trigger('click');
        await flushPromises();

        expect(mockAddCalendarToFundingPlan).toHaveBeenCalledWith('cal-1', undefined);
        expect(wrapper.emitted('plan-started')).toHaveLength(1);
      });
    });

    it('keeps the retry message for a failure that retrying can fix', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());
      mockCreateCheckoutSession.mockRejectedValue({ response: { status: 500, data: {} } });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      expect(wrapper.find('.error-message').text()).toBe('Failed to start your funding plan. Please try again.');
    });
  });

  describe('PayPal (inert in v1)', () => {
    // DEC-007 keeps PayPal out of SUPPORTED_PROVIDER_TYPES, so a PayPal-only
    // instance offers nothing this release can charge against. The form treats
    // that as the zero-provider state rather than offering a submit that
    // cannot succeed.
    it('shows the no-providers message when PayPal is the only provider', async () => {
      mockGetOptions.mockResolvedValue(makePayPalOptions());

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      expect(wrapper.find('.no-providers-message').exists()).toBe(true);
      expect(wrapper.find('button.btn--primary').exists()).toBe(false);
    });
  });

  describe('Result state via onComplete callback', () => {
    it('shows success message when onComplete fires and API confirms completion', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance, triggerOnComplete } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      mockGetCheckoutSessionStatus.mockResolvedValue({
        status: 'complete',
        customer_email: 'test@example.com',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      // Trigger the onComplete callback that Stripe would fire
      triggerOnComplete();
      await flushPromises();

      expect(mockGetCheckoutSessionStatus).toHaveBeenCalledWith('cs_test_session');
      expect(wrapper.find('.success-message').exists()).toBe(true);
    });

    it('shows error message when onComplete fires and API reports expired', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance, triggerOnComplete } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      mockGetCheckoutSessionStatus.mockResolvedValue({
        status: 'expired',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      triggerOnComplete();
      await flushPromises();

      expect(wrapper.find('.error-message').exists()).toBe(true);
    });

    it('shows error when API verification fails after onComplete', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance, triggerOnComplete } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      mockGetCheckoutSessionStatus.mockRejectedValue(new Error('Network error'));

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      triggerOnComplete();
      await flushPromises();

      // Should show error since payment verification could not be confirmed
      expect(wrapper.find('.error-message').exists()).toBe(true);
    });

    it('treats a completion refused for an existing plan like a refused checkout', async () => {
      // A duplicate checkout that reached payment is refused at verification:
      // the account already holds a plan, so the form points there and offers
      // to add this calendar instead of reporting a retryable failure.
      const OFFER = { billingCycle: 'monthly', price: 1000000, currency: 'USD', payWhatYouCan: false };
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockCheckout, mockStripeInstance, triggerOnComplete } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });
      mockGetCheckoutSessionStatus.mockRejectedValue({
        response: { status: 409, data: { errorName: 'ActiveFundingPlanExistsError' } },
      });
      // Hold the offer read open so the moment between the checkout's
      // destruction and the refusal is observable.
      let resolveOffer: (offer: typeof OFFER) => void = () => {};
      mockGetAddToPlanOffer.mockReturnValue(new Promise((resolve) => {
        resolveOffer = resolve;
      }));

      const wrapper = await mountFundingForm({ calendarId: 'cal-1' }, LEAF_WITH_JUNK_QUERY, document.body);
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      triggerOnComplete();
      await flushPromises();

      // While the offer is read, the checkout state's alert stays empty: the
      // message is announced once, by the configure state's alert.
      expect(mockCheckout.destroy).toHaveBeenCalledTimes(1);
      expect(wrapper.find('.checkout-state .error-message').exists()).toBe(false);

      resolveOffer(OFFER);
      await flushPromises();

      const message = wrapper.find('.error-message');
      expect(wrapper.find('.checkout-state').exists()).toBe(false);
      expect(wrapper.find('.result-state').exists()).toBe(false);
      expect(message.text()).toContain('already has a funding plan');
      expect(document.activeElement).toBe(message.element);
      expect(mockGetAddToPlanOffer).toHaveBeenCalledTimes(1);
      expect(wrapper.find('.funding-add-to-plan').text()).toContain('$10.00');
    });

    it('emits plan-started when done button clicked after success', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance, triggerOnComplete } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      mockGetCheckoutSessionStatus.mockResolvedValue({
        status: 'complete',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      triggerOnComplete();
      await flushPromises();

      const doneButton = wrapper.find('.result-state button.btn--primary');
      expect(doneButton.exists()).toBe(true);
      await doneButton.trigger('click');
      await flushPromises();

      expect(wrapper.emitted('plan-started')).toBeTruthy();
    });

    it('returns to configure state when try again clicked after error', async () => {
      mockGetOptions.mockResolvedValue(makeStripeOptions());

      const { mockStripeInstance, triggerOnComplete } = makeMockStripeWithCallbackCapture();
      mockLoadStripe.mockResolvedValue(mockStripeInstance);

      mockCreateCheckoutSession.mockResolvedValue({
        clientSecret: 'cs_test_secret',
        sessionId: 'cs_test_session',
      });

      mockGetCheckoutSessionStatus.mockResolvedValue({
        status: 'expired',
      });

      const wrapper = await mountFundingForm();
      currentWrapper = wrapper;

      await wrapper.find('button.btn--primary').trigger('click');
      await flushPromises();

      triggerOnComplete();
      await flushPromises();

      const tryAgainButton = wrapper.find('.result-state button.btn--secondary');
      expect(tryAgainButton.exists()).toBe(true);
      await tryAgainButton.trigger('click');
      await flushPromises();

      expect(wrapper.findAll('.cycle-option')).toHaveLength(2);
    });
  });
});

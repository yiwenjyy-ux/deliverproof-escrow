use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{token, Address, BytesN, Env};

struct Fixture {
    env: Env,
    client: DeliverProofEscrowClient<'static>,
    token: Address,
    buyer: Address,
    seller: Address,
    arbiter: Address,
    hash: BytesN<32>,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let contract_id = env.register(DeliverProofEscrow, ());
    let client = DeliverProofEscrowClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = sac.address();
    let buyer = Address::generate(&env);
    let seller = Address::generate(&env);
    let arbiter = Address::generate(&env);
    token::StellarAssetClient::new(&env, &token).mint(&buyer, &10_000);

    Fixture {
        env: env.clone(),
        client,
        token,
        buyer,
        seller,
        arbiter,
        hash: BytesN::from_array(&env, &[7u8; 32]),
    }
}

fn balance(f: &Fixture, who: &Address) -> i128 {
    token::Client::new(&f.env, &f.token).balance(who)
}

fn create(f: &Fixture, deadline: u64) -> u64 {
    f.client.create(
        &f.buyer,
        &f.seller,
        &f.arbiter,
        &f.token,
        &1_000,
        &f.hash,
        &deadline,
    )
}

#[test]
fn happy_path_lock_deliver_release() {
    let f = setup();
    let id = create(&f, 2_000);
    assert_eq!(id, 1);
    assert_eq!(f.client.count(), 1);
    assert_eq!(balance(&f, &f.buyer), 9_000);

    f.client.submit_delivery(&id, &f.seller, &f.hash);
    assert_eq!(f.client.get_escrow(&id).status, STATUS_DELIVERED);

    f.client.release(&id, &f.buyer);
    assert_eq!(f.client.get_escrow(&id).status, STATUS_RELEASED);
    assert_eq!(balance(&f, &f.seller), 1_000);
}

#[test]
fn wrong_hash_is_rejected_and_funds_stay_locked() {
    let f = setup();
    let id = create(&f, 2_000);
    let wrong = BytesN::from_array(&f.env, &[9u8; 32]);
    let result = f.client.try_submit_delivery(&id, &f.seller, &wrong);
    assert!(result.is_err());
    assert_eq!(f.client.get_escrow(&id).status, STATUS_FUNDED);
    assert_eq!(balance(&f, &f.seller), 0);
}

#[test]
fn expired_without_delivery_refunds_buyer() {
    let f = setup();
    let id = create(&f, 2_000);
    // Too early: refund must fail.
    assert!(f.client.try_refund_expired(&id).is_err());
    f.env.ledger().set_timestamp(2_001);
    f.client.refund_expired(&id);
    assert_eq!(f.client.get_escrow(&id).status, STATUS_REFUNDED);
    assert_eq!(balance(&f, &f.buyer), 10_000);
}

#[test]
fn seller_auto_claims_after_deadline_once_delivered() {
    let f = setup();
    let id = create(&f, 2_000);
    f.client.submit_delivery(&id, &f.seller, &f.hash);
    // Buyer silent; seller cannot claim before the deadline...
    assert!(f.client.try_release(&id, &f.seller).is_err());
    // ...but can after it.
    f.env.ledger().set_timestamp(2_001);
    f.client.release(&id, &f.seller);
    assert_eq!(balance(&f, &f.seller), 1_000);
}

#[test]
fn dispute_resolved_by_arbiter_only() {
    let f = setup();
    let id = create(&f, 2_000);
    f.client.dispute(&id, &f.buyer);
    assert_eq!(f.client.get_escrow(&id).status, STATUS_DISPUTED);
    // A non-arbiter cannot resolve.
    assert!(f.client.try_resolve(&id, &f.buyer, &true).is_err());
    f.client.resolve(&id, &f.arbiter, &false);
    assert_eq!(f.client.get_escrow(&id).status, STATUS_REFUNDED);
    assert_eq!(balance(&f, &f.buyer), 10_000);
}

#[test]
fn invalid_inputs_are_rejected() {
    let f = setup();
    // Zero amount.
    assert!(f
        .client
        .try_create(&f.buyer, &f.seller, &f.arbiter, &f.token, &0, &f.hash, &2_000)
        .is_err());
    // Past deadline.
    assert!(f
        .client
        .try_create(&f.buyer, &f.seller, &f.arbiter, &f.token, &100, &f.hash, &500)
        .is_err());
    // Buyer == seller.
    assert!(f
        .client
        .try_create(&f.buyer, &f.buyer, &f.arbiter, &f.token, &100, &f.hash, &2_000)
        .is_err());
    // Unknown id.
    assert!(f.client.try_get_escrow(&99).is_err());
}

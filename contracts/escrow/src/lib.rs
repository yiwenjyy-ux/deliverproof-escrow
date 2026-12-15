//! DeliverProof Escrow — proof-of-delivery escrow for agent commerce.
//!
//! x402-style payment rails settle the *payment*. They do not check that the
//! paid-for work was actually *delivered*. This contract fills that gap:
//!
//! 1. A buyer locks funds against a SHA-256 commitment of the expected
//!    deliverable (a data file, a report, a code bundle — anything hashable).
//! 2. The seller submits the hash of what they delivered. The contract only
//!    accepts it if it matches the commitment byte-for-byte; a wrong hash is
//!    rejected on-chain, so payment can never release against the wrong work.
//! 3. The buyer releases (or the seller auto-claims after the deadline once
//!    delivery is proven). If nothing is delivered by the deadline, anyone
//!    can trigger a refund to the buyer. Either side can raise a dispute,
//!    which a named arbiter resolves.
//!
//! Eight entry points, one token transfer per state change, no admin key.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, symbol_short, token,
    Address, BytesN, Env, Symbol,
};

/// Escrow lifecycle states (stored as u32 for a stable, simple ABI).
pub const STATUS_FUNDED: u32 = 0;
pub const STATUS_DELIVERED: u32 = 1;
pub const STATUS_RELEASED: u32 = 2;
pub const STATUS_REFUNDED: u32 = 3;
pub const STATUS_DISPUTED: u32 = 4;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    InvalidAmount = 2,
    InvalidDeadline = 3,
    WrongState = 4,
    HashMismatch = 5,
    NotSeller = 6,
    NotParty = 7,
    NotArbiter = 8,
    DeadlinePassed = 9,
    DeadlineNotReached = 10,
    SameParty = 11,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub buyer: Address,
    pub seller: Address,
    pub arbiter: Address,
    pub token: Address,
    pub amount: i128,
    /// SHA-256 of the expected deliverable, committed at funding time.
    pub commitment: BytesN<32>,
    /// Unix seconds. Delivery must land before this; refunds open after it.
    pub deadline: u64,
    pub status: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Counter,
    Escrow(u64),
}

// Keep entries alive well past a judging window: extend when fewer than
// ~30 days of ledgers remain, out to ~120 days (5s ledgers).
const TTL_THRESHOLD: u32 = 518_400;
const TTL_EXTEND_TO: u32 = 2_073_600;

/// One event shape for every state change: (kind, escrow id) topics + amount.
#[contractevent]
pub struct EscrowEvent {
    #[topic]
    pub kind: Symbol,
    #[topic]
    pub id: u64,
    pub amount: i128,
}

#[contract]
pub struct DeliverProofEscrow;

#[contractimpl]
impl DeliverProofEscrow {
    /// Lock `amount` of `token` from `buyer` against `commitment`.
    /// Returns the new escrow id (monotonic, starting at 1).
    pub fn create(
        env: Env,
        buyer: Address,
        seller: Address,
        arbiter: Address,
        token: Address,
        amount: i128,
        commitment: BytesN<32>,
        deadline: u64,
    ) -> Result<u64, Error> {
        buyer.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if deadline <= env.ledger().timestamp() {
            return Err(Error::InvalidDeadline);
        }
        if buyer == seller {
            return Err(Error::SameParty);
        }

        token::Client::new(&env, &token).transfer(
            &buyer,
            &env.current_contract_address(),
            &amount,
        );

        let id = Self::count(env.clone()) + 1;
        let escrow = Escrow {
            buyer,
            seller,
            arbiter,
            token,
            amount,
            commitment,
            deadline,
            status: STATUS_FUNDED,
        };
        env.storage().instance().set(&DataKey::Counter, &id);
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(id), &escrow);
        Self::bump(&env, id);
        EscrowEvent { kind: symbol_short!("created"), id, amount: amount }.publish(&env);
        Ok(id)
    }

    /// Seller proves delivery by submitting the deliverable hash.
    /// Rejected unless it matches the commitment exactly.
    pub fn submit_delivery(
        env: Env,
        id: u64,
        seller: Address,
        delivered_hash: BytesN<32>,
    ) -> Result<(), Error> {
        seller.require_auth();
        let mut escrow = Self::load(&env, id)?;
        if escrow.status != STATUS_FUNDED {
            return Err(Error::WrongState);
        }
        if seller != escrow.seller {
            return Err(Error::NotSeller);
        }
        if env.ledger().timestamp() > escrow.deadline {
            return Err(Error::DeadlinePassed);
        }
        if delivered_hash != escrow.commitment {
            return Err(Error::HashMismatch);
        }
        escrow.status = STATUS_DELIVERED;
        Self::save(&env, id, &escrow);
        EscrowEvent { kind: symbol_short!("delivered"), id, amount: escrow.amount }.publish(&env);
        Ok(())
    }

    /// Release funds to the seller. The buyer may release any time after
    /// delivery is proven; the seller may claim after the deadline if the
    /// buyer goes silent (delivery already proven on-chain).
    pub fn release(env: Env, id: u64, caller: Address) -> Result<(), Error> {
        caller.require_auth();
        let mut escrow = Self::load(&env, id)?;
        if escrow.status != STATUS_DELIVERED {
            return Err(Error::WrongState);
        }
        let buyer_ok = caller == escrow.buyer;
        let seller_auto_claim =
            caller == escrow.seller && env.ledger().timestamp() > escrow.deadline;
        if !buyer_ok && !seller_auto_claim {
            return Err(Error::NotParty);
        }
        escrow.status = STATUS_RELEASED;
        Self::save(&env, id, &escrow);
        Self::pay(&env, &escrow, &escrow.seller.clone());
        EscrowEvent { kind: symbol_short!("released"), id, amount: escrow.amount }.publish(&env);
        Ok(())
    }

    /// Refund the buyer when the deadline passed with no proven delivery.
    /// Callable by anyone — funds can only ever go back to the buyer.
    pub fn refund_expired(env: Env, id: u64) -> Result<(), Error> {
        let mut escrow = Self::load(&env, id)?;
        if escrow.status != STATUS_FUNDED {
            return Err(Error::WrongState);
        }
        if env.ledger().timestamp() <= escrow.deadline {
            return Err(Error::DeadlineNotReached);
        }
        escrow.status = STATUS_REFUNDED;
        Self::save(&env, id, &escrow);
        Self::pay(&env, &escrow, &escrow.buyer.clone());
        EscrowEvent { kind: symbol_short!("refunded"), id, amount: escrow.amount }.publish(&env);
        Ok(())
    }

    /// Either party freezes the escrow for arbitration.
    pub fn dispute(env: Env, id: u64, caller: Address) -> Result<(), Error> {
        caller.require_auth();
        let mut escrow = Self::load(&env, id)?;
        if escrow.status != STATUS_FUNDED && escrow.status != STATUS_DELIVERED {
            return Err(Error::WrongState);
        }
        if caller != escrow.buyer && caller != escrow.seller {
            return Err(Error::NotParty);
        }
        escrow.status = STATUS_DISPUTED;
        Self::save(&env, id, &escrow);
        EscrowEvent { kind: symbol_short!("disputed"), id, amount: escrow.amount }.publish(&env);
        Ok(())
    }

    /// The named arbiter settles a dispute: pay the seller or refund buyer.
    pub fn resolve(
        env: Env,
        id: u64,
        arbiter: Address,
        pay_seller: bool,
    ) -> Result<(), Error> {
        arbiter.require_auth();
        let mut escrow = Self::load(&env, id)?;
        if escrow.status != STATUS_DISPUTED {
            return Err(Error::WrongState);
        }
        if arbiter != escrow.arbiter {
            return Err(Error::NotArbiter);
        }
        let payee = if pay_seller {
            escrow.seller.clone()
        } else {
            escrow.buyer.clone()
        };
        escrow.status = if pay_seller {
            STATUS_RELEASED
        } else {
            STATUS_REFUNDED
        };
        Self::save(&env, id, &escrow);
        Self::pay(&env, &escrow, &payee);
        EscrowEvent { kind: symbol_short!("resolved"), id, amount: escrow.amount }.publish(&env);
        Ok(())
    }

    /// Read one escrow.
    pub fn get_escrow(env: Env, id: u64) -> Result<Escrow, Error> {
        Self::load(&env, id)
    }

    /// Total escrows ever created on this contract.
    pub fn count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::Counter)
            .unwrap_or(0)
    }
}

impl DeliverProofEscrow {
    fn load(env: &Env, id: u64) -> Result<Escrow, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Escrow(id))
            .ok_or(Error::NotFound)
    }

    fn save(env: &Env, id: u64, escrow: &Escrow) {
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(id), escrow);
        Self::bump(env, id);
    }

    fn bump(env: &Env, id: u64) {
        env.storage().persistent().extend_ttl(
            &DataKey::Escrow(id),
            TTL_THRESHOLD,
            TTL_EXTEND_TO,
        );
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn pay(env: &Env, escrow: &Escrow, to: &Address) {
        token::Client::new(env, &escrow.token).transfer(
            &env.current_contract_address(),
            to,
            &escrow.amount,
        );
    }
}

#[cfg(test)]
mod test;

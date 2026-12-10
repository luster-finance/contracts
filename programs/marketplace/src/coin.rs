use crate::{contexts::Coin, state::MarketError};
use anchor_lang::prelude::*;
use mpl_core::{
    accounts::{BaseAssetV1, BaseCollectionV1, PluginHeaderV1, PluginRegistryV1},
    instructions::TransferV1CpiBuilder,
    types::{Key as CoreKey, Plugin, PluginType, Royalties, UpdateAuthority},
};
use solana_sha256_hasher::hashv;

pub struct Identity {
    pub collection: Pubkey,
    pub design: Pubkey,
    pub royalties: Option<Royalties>,
}

// Both the registry and every variable-length Core field are bounded by the account size cap.
fn royalties(data: &[u8], tail: &[u8]) -> Result<Option<Royalties>> {
    if tail.is_empty() {
        return Ok(None);
    }
    let header = PluginHeaderV1::from_bytes(tail).map_err(|_| MarketError::Asset)?;
    require!(header.key == CoreKey::PluginHeaderV1, MarketError::Asset);
    let offset = header.plugin_registry_offset as usize;
    let records = PluginRegistryV1::from_bytes(data.get(offset..).ok_or(MarketError::Asset)?)
        .map_err(|_| MarketError::Asset)?;
    require!(
        records.key == CoreKey::PluginRegistryV1
            && records.registry.len() <= 16
            && records.external_registry.is_empty(),
        MarketError::Asset
    );
    let mut result = None;
    for record in records.registry {
        match record.plugin_type {
            PluginType::Royalties => {
                let mut slice = data
                    .get(record.offset as usize..offset)
                    .ok_or(MarketError::Asset)?;
                let Plugin::Royalties(r) = borsh::BorshDeserialize::deserialize(&mut slice)
                    .map_err(|_| MarketError::Asset)?
                else {
                    return err!(MarketError::Asset);
                };
                require!(
                    result.is_none()
                        && r.basis_points <= 10000
                        && r.creators.len() <= 5
                        && (r.creators.is_empty() && r.basis_points == 0
                            || r.creators
                                .iter()
                                .map(|c| u16::from(c.percentage))
                                .sum::<u16>()
                                == 100),
                    MarketError::Split
                );
                result = Some(r);
            }
            PluginType::Attributes
            | PluginType::Edition
            | PluginType::MasterEdition
            | PluginType::ImmutableMetadata
            | PluginType::VerifiedCreators
            | PluginType::Autograph => (),
            _ => return err!(MarketError::Asset),
        }
    }
    Ok(result)
}

impl<'info> Coin<'info> {
    pub fn identity(&self, owner: Pubkey) -> Result<Identity> {
        let data = self.asset.try_borrow_data()?;
        require!(data.len() <= 8192, MarketError::Asset);
        let mut tail: &[u8] = &data;
        let base: BaseAssetV1 =
            borsh::BorshDeserialize::deserialize(&mut tail).map_err(|_| MarketError::Asset)?;
        require!(
            base.key == CoreKey::AssetV1 && base.owner == owner,
            MarketError::Asset
        );
        let asset_royalty = royalties(&data, tail)?;
        let (collection, namespace, collection_royalty) =
            match (base.update_authority, &self.collection) {
                (UpdateAuthority::Collection(k), Some(account)) if k == account.key() => {
                    let data = account.try_borrow_data()?;
                    require!(data.len() <= 8192, MarketError::Asset);
                    let mut tail: &[u8] = &data;
                    let c: BaseCollectionV1 = borsh::BorshDeserialize::deserialize(&mut tail)
                        .map_err(|_| MarketError::Asset)?;
                    require!(c.key == CoreKey::CollectionV1, MarketError::Asset);
                    (k, k, royalties(&data, tail)?)
                }
                (UpdateAuthority::Address(_) | UpdateAuthority::None, None) => {
                    (Pubkey::default(), self.asset.key(), None)
                }
                _ => return err!(MarketError::Asset),
            };
        let name = base
            .name
            .rsplit_once(" #")
            .filter(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            .map_or(base.name.as_str(), |(s, _)| s);
        let design = Pubkey::new_from_array(
            hashv(&[b"luster-design-v1", namespace.as_ref(), name.as_bytes()]).to_bytes(),
        );
        Ok(Identity {
            collection,
            design,
            royalties: asset_royalty.or(collection_royalty),
        })
    }
    pub fn transfer(
        &self,
        payer: &AccountInfo<'info>,
        authority: &AccountInfo<'info>,
        to: &AccountInfo<'info>,
        system: &AccountInfo<'info>,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        TransferV1CpiBuilder::new(&self.core_program)
            .asset(&self.asset)
            .collection(self.collection.as_deref())
            .payer(payer)
            .authority(Some(authority))
            .new_owner(to)
            .system_program(Some(system))
            .invoke_signed(seeds)?;
        Ok(())
    }
}

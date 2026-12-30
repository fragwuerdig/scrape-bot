const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const { SigningStargateClient } = require('@cosmjs/stargate');
const { SigningCosmWasmClient, CosmWasmClient } = require('@cosmjs/cosmwasm-stargate');
const { DirectSecp256k1HdWallet } = require("@cosmjs/proto-signing");
const {stringToPath} = require('@cosmjs/crypto');
const dotenv = require('dotenv');
dotenv.config();


const program = new Command();

const RPC = process.env.RPC_URL;
if (!RPC) {
    console.log('RPC_URL is not set');
    process.exit(1);
}

const fetchTokenBalance = async (tokenAddress, holder) => {
    const client = await CosmWasmClient.connect(RPC);
    const res = await client.queryContractSmart(tokenAddress, {
        balance: {
            address: holder,
        },
    });
    return Number(res.balance);
}

program
    .version('1.0.0')
    .description('Airdrop execution script')
    .requiredOption('-f, --file <filename>', 'CSV file containing addresses and amounts')
    .requiredOption('-t, --token <token>', 'Token address to be airdropped')
    .requiredOption('-s, --seed <seed>', 'Sender seed phrase for the airdrop')
    .action(async (options) => {
        
        const filePath = path.resolve(options.file);
        
        const tokenAddress = options.token;
        if (!fs.existsSync(filePath)) {
            console.error(`Error: File "${filePath}" does not exist.`);
            process.exit(1);
        }
        
        const weights = [];
        
        try {
            const fileContent = fs.readFileSync(filePath, 'utf8');
            const lines = fileContent.split('\n');
            for (const line of lines) {
            const [address, weight] = line.split(',');
            if (address && weight) {
                weights.push({ address: address.trim(), weight: parseFloat(weight.trim()) });
            }
            }
        } catch (err) {
            console.error('Error reading the CSV file:', err.message);
            process.exit(1);
        }

        const wallet = await DirectSecp256k1HdWallet.fromMnemonic(options.seed, {
            prefix: "terra",
            hdPaths: [stringToPath("m/44'/330'/0'/0/0")]
        });
        
        const srcAddress = (await wallet.getAccounts())[0].address;
        const balance = await fetchTokenBalance(options.token, srcAddress);

        const drops = weights.map((item) => {
            return{
                address: item.address,
                amount: Math.floor(item.weight * balance),
            };
        })
        const filteredDrops = drops.filter((item) => item.amount > 0);

        const batchSize = 25;
        const batches = [];
        const startIdx = 0;
        
        for (let i = 0; i < filteredDrops.length; i += batchSize) {
            batches.push(filteredDrops.slice(i, i + batchSize));
        }

        for (const [index, batch] of batches.entries()) {
            if ( index < startIdx) {
                continue;
            }
            console.log(`Processing batch ${index + 1}/${batches.length}`);
            const client = await SigningCosmWasmClient.connectWithSigner(RPC, wallet);
            msgs = batch.map((item) => {
                return {
                    contractAddress: tokenAddress,
                    msg: {
                        transfer: {
                            amount: item.amount.toString(),
                            recipient: item.address,
                        }
                    }
                };
            })
            //const result = await client.executeMultiple(srcAddress, msgs, "auto", "Airdrop")
            //console.log(result);
            await new Promise(resolve => setTimeout(resolve, 6000));
        }
        
    });

program.parse(process.argv);

/*const options = program.opts();


const airdropData = [];

fs.createReadStream(filePath)
    .pipe(csv(['address', 'amount']))
    .on('data', (row) => {
        airdropData.push(row);
    })
    .on('end', () => {
        console.log('CSV file successfully read into memory.');
        console.log('Token Address:', tokenAddress);
        console.log('Airdrop Data:', airdropData);
    })
    .on('error', (err) => {
        console.error('Error reading the CSV file:', err.message);
        process.exit(1);
    });*/
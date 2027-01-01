// A hook command for the tests. It appends what it read to the log named first, then answers as asked: with the
// JSON given second, or with the behaviour that word names.
import fs from 'node:fs';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
    const [log, mode] = process.argv.slice(2);
    fs.appendFileSync(log, input);

    if (mode === 'crash') {
        process.stderr.write('the hook broke');
        process.exit(1);
    }

    if (mode === 'exit2') {
        process.stderr.write('refused by policy');
        process.exit(2);
    }

    if (mode === 'stdout2') {
        process.stdout.write('use a tabs file');
        process.exit(2);
    }

    if (mode === 'sleep') {
        fs.writeFileSync(`${log}.pid`, String(process.pid));
        setInterval(() => undefined, 1000);

        return;
    }

    // `once <marker file>|<answer>`: the answer the first time only, by the marker file it leaves.
    if (mode.startsWith('once ')) {
        const [marker, answer] = mode.slice(5).split('|');
        const first = !fs.existsSync(marker);

        if (first) {
            fs.writeFileSync(marker, '');
        }

        process.stdout.write(`${first ? answer : '{}'}\n`);

        return;
    }

    if (mode === 'env') {
        process.stdout.write(
            `${JSON.stringify({ cwd: process.cwd(), home: process.env.HOME, where: process.env.WHERE })}\n`,
        );

        return;
    }

    process.stdout.write(`${mode}\n`);
});

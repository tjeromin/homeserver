import smtplib, ssl
import subprocess
import sys
from pathlib import Path

REPO_DIR = Path(__file__).resolve().parent.parent


def read_env(file):
    lines = file.read_text().splitlines()
    return dict(line.split('=', 1) for line in lines if '=' in line and not line.startswith('#'))


def check_updates():
    # a problem with the update check must not prevent the mail about the disks
    try:
        result = subprocess.run([sys.executable, str(REPO_DIR / 'update_check' / 'check_updates.py')],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=300)
        return result.stdout
    except (OSError, subprocess.SubprocessError) as e:
        return f'update check failed: {e}'


output1 = subprocess.run(['df', '-h', '/mnt/drive1'], stdout=subprocess.PIPE, text=True)
output2 = subprocess.run(['df', '-h', '/mnt/drive2'], stdout=subprocess.PIPE, text=True)
outputMainDisk = subprocess.run(['df', '-h', '/'], stdout=subprocess.PIPE, text=True)
output_rsync = subprocess.run(['sudo', 'rsync', '-avn', '--delete', '/mnt/drive1/', '/mnt/drive2'], stdout=subprocess.PIPE, text=True)
output_smartctl = subprocess.run(['sudo', 'smartctl', '-a', '/dev/sdb'], stdout=subprocess.PIPE, text=True)

port = 465  # For SSL
password = read_env(REPO_DIR / 'env_files' / 'check_disk.env')['SMTP_PASSWORD']
smtp_server = "smtp.gmail.com"
sender_email = "tinocloud.cloudns@gmail.com"  # Enter your address
receiver_email = "davidjer@hotmail.de"  # Enter receiver address
message = """\
Subject: tinocloud

OS Disk:
""" + outputMainDisk.stdout + """

Disk 1:
""" + output1.stdout + """

Disk 2:
""" + output2.stdout + """
Docker updates:
""" + check_updates() + """

rsync: 
""" + output_rsync.stdout + """


smartctl:
""" + output_smartctl.stdout

# the mail is sent as ascii
message = message.encode('ascii', 'replace').decode()

# Create a secure SSL context
context = ssl.create_default_context()

with smtplib.SMTP_SSL(smtp_server, port, context=context) as server:
    server.login(sender_email, password)
    server.sendmail(sender_email, receiver_email, message)

